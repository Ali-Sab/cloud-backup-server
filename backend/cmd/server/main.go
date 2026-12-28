package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/ali-sab/cloudbackupserver/backend/internal/api"
	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/config"
	"github.com/ali-sab/cloudbackupserver/backend/internal/importer"
	"github.com/ali-sab/cloudbackupserver/backend/internal/releases"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// maxTickCredit is the most bin age that one housekeeping tick can add.
const maxTickCredit = 2 * time.Hour

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := command(ctx, os.Args[1:], os.Getenv, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

// run serves until ctx is done.
func run(ctx context.Context, getenv func(string) string) error {
	cfg, err := config.Load(getenv)
	if err != nil {
		return err
	}
	if err := prepareDataDir(cfg.DataDir); err != nil {
		return err
	}
	if cfg.ImportEnabled {
		if err := importer.CheckDirs(cfg.ImportStagingDir, cfg.DataDir); err != nil {
			return err
		}
	}

	unlock, err := blobstore.Lock(cfg.DataDir)
	if errors.Is(err, blobstore.ErrLocked) {
		return fmt.Errorf("another server or a maintenance command is using the data directory: %w", err)
	}
	if err != nil {
		return err
	}
	defer func() { _ = unlock() }()

	bs, err := blobstore.New(cfg.DataDir)
	if err != nil {
		return err
	}
	dbPath := filepath.Join(cfg.DataDir, dbFileName)
	noData := false
	info, err := os.Stat(dbPath)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		noData = true
	case err != nil:
		return err
	case info.Size() == 0:
		noData = true
	default:
		v, err := store.SchemaVersion(ctx, dbPath)
		if err != nil {
			return err
		}
		noData = v == 0
	}
	// The marker is on disk before the schema is created, so a crash cannot lose it.
	if noData {
		if err := noteNewDatabase(cfg.DataDir, bs); err != nil {
			return err
		}
	}

	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	// Every start with a marker raises the IDs again. This repairs a start that stopped after
	// the schema was made, and the second call changes nothing.
	marker := filepath.Join(cfg.DataDir, recoveryMarkerName)
	_, err = os.Stat(marker)
	switch {
	case err == nil:
		if err := st.RaiseNewIDs(ctx); err != nil {
			return err
		}
		log.Printf("WARNING: recovery-needed marker present; old snapshots are not pruned. Delete %s after recovery is finished.", marker)
	case errors.Is(err, fs.ErrNotExist):
	default:
		return err
	}

	keys, err := auth.NewJWKSProvider(cfg.AccountManagerInternalURL+"/.well-known/jwks.json", 10, 3*time.Second)
	if err != nil {
		return err
	}
	oa := auth.New(auth.Config{
		PublicOrigin:       cfg.PublicOrigin,
		AuthorizeURL:       cfg.AccountManagerURL + "/authorize",
		TokenURL:           cfg.AccountManagerInternalURL + "/token",
		Issuer:             cfg.JWTIssuer,
		ClientID:           cfg.OAuthClientID,
		ClientSecret:       cfg.OAuthClientSecret,
		DeviceClientID:     cfg.OAuthDeviceClientID,
		DeviceClientSecret: cfg.OAuthDeviceClientSecret,
		AllowedUsers:       cfg.AllowedUsers,
		CookieSecure:       cfg.CookieSecure,
	}, st, keys)
	if err := oa.Prepare(ctx); err != nil {
		return err
	}
	s := api.New(cfg, st, bs, oa)
	var imp *importer.Importer
	if cfg.ImportEnabled {
		// The server must run so that the user can restore the folder.
		_, err := st.GetFolderByID(ctx, cfg.ImportFolderID)
		if errors.Is(err, store.ErrNotFound) {
			log.Print("warning: IMPORT_FOLDER_ID is not a live folder; import runs fail until it is")
		} else if err != nil {
			return err
		}
		imp = importer.New(importer.Options{
			Store: st, Blobs: bs, BlobLock: s.BlobLock(), CheckPath: api.ValidatePath,
			StagingDir: cfg.ImportStagingDir, DataDir: cfg.DataDir, FolderID: cfg.ImportFolderID,
			MinFreeBytes: cfg.MinFreeBytes, MaxFileBytes: cfg.MaxUploadBytes,
		})
		s.SetImporter(imp)
	}
	var mirror *releases.Mirror
	if cfg.ReleaseRepo != "" {
		mirror, err = releases.New(releases.Options{
			Repo: cfg.ReleaseRepo, DataDir: cfg.DataDir, Free: bs.FreeBytes, MinFreeBytes: cfg.MinFreeBytes,
		})
		if err != nil {
			return err
		}
		s.SetReleases(mirror)
	}

	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return err
	}

	bgCtx, cancelBG := context.WithCancel(ctx)
	checkerDone := make(chan struct{})
	go func() {
		defer close(checkerDone)
		oa.RunSessionChecks(bgCtx)
	}()
	houseDone := make(chan struct{})
	go func() {
		defer close(houseDone)
		housekeeping(bgCtx, st, s)
	}()
	snapshotDone := make(chan struct{})
	go func() {
		defer close(snapshotDone)
		snapshotLoop(bgCtx, st, cfg.DataDir)
	}()
	var mirrorDone chan struct{}
	if mirror != nil {
		mirrorDone = make(chan struct{})
		go func() {
			defer close(mirrorDone)
			mirror.Run(bgCtx)
		}()
	}

	// No read or write timeout, because uploads and downloads stream.
	srv := &http.Server{Handler: s.Routes(), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()
	log.Printf("listening on %s", ln.Addr())

	var serve error
	select {
	case <-ctx.Done():
	case serve = <-serveErr:
	}

	cancelBG()
	// The run must stop before the store closes.
	if imp != nil {
		imp.Close()
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("error: shutdown: %v", err)
		_ = srv.Close()
	}
	<-checkerDone
	<-houseDone
	<-snapshotDone
	if mirror != nil {
		<-mirrorDone
	}
	if serve != nil && !errors.Is(serve, http.ErrServerClosed) {
		return serve
	}
	return nil
}

// prepareDataDir makes the data directory owner-only, and new files owner-only too.
func prepareDataDir(dir string) error {
	setUmask()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

// housekeeping runs every hour until ctx is done. Bin age follows the server running time.
func housekeeping(ctx context.Context, st *store.Store, s *api.Server) {
	lastTick := time.Now()
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		elapsed := time.Since(lastTick)
		lastTick = time.Now()

		if err := st.DeleteExpired(ctx, time.Now().UnixMilli()); err != nil {
			log.Printf("error: delete expired sessions: %v", err)
		}
		users, err := binTick(ctx, st, elapsed)
		if err != nil {
			log.Printf("error: bin tick: %v", err)
			continue
		}
		for _, u := range users {
			s.GCBlobs(ctx, u)
		}
		if len(users) > 0 {
			log.Printf("info: bin purge removed entries for %d users", len(users))
		}
	}
}

// binTick adds elapsed (at most maxTickCredit) to every bin entry, purges old ones and returns the affected user IDs.
func binTick(ctx context.Context, st *store.Store, elapsed time.Duration) ([]int64, error) {
	elapsed = min(max(elapsed, 0), maxTickCredit)
	if err := st.AgeTrash(ctx, elapsed.Milliseconds()); err != nil {
		return nil, err
	}
	return st.PurgeAged(ctx, (api.BinRetention + maxTickCredit).Milliseconds())
}
