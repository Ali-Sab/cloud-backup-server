package main

import (
	"context"
	"errors"
	"fmt"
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
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// maxTickCredit is the most bin age that one housekeeping tick can add.
const maxTickCredit = 2 * time.Hour

func main() {
	if len(os.Args) > 1 && os.Args[1] != "serve" {
		log.Fatalf("unknown command %q", os.Args[1])
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Getenv); err != nil {
		log.Fatal(err)
	}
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

	st, err := store.Open(filepath.Join(cfg.DataDir, "db.sqlite"))
	if err != nil {
		return err
	}
	defer st.Close()

	bs, err := blobstore.New(cfg.DataDir)
	if err != nil {
		return err
	}
	if st.IsNew() {
		empty, err := bs.IsEmpty()
		if err != nil {
			return fmt.Errorf("check blob directory: %s", blobstore.ErrorText(err))
		}
		if !empty {
			log.Printf("WARNING: blob files exist but the database is new. Restore the latest snapshot from /data/snapshots before backing up (see docs/architecture.md, Recovery). The server will not delete these files.")
		}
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
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("error: shutdown: %v", err)
		_ = srv.Close()
	}
	<-checkerDone
	<-houseDone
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
