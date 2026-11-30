package auth

import (
	"context"
	"errors"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

var (
	ErrSessionEnded = errors.New("session ended")
	ErrSessionStale = errors.New("session check unavailable")
)

// WithLiveSession runs fn only if the session of p still exists and has a recent AM check.
// It holds revokeMu during fn, so a back-channel notice is ordered before the check or after fn.
// Lock order: the api blob lock, then revokeMu, then mu. fn must not write a response,
// call an OAuth method or take the blob lock.
func (o *OAuth) WithLiveSession(ctx context.Context, p Principal, fn func() error) error {
	o.revokeMu.Lock()
	defer o.revokeMu.Unlock()
	s, err := o.st.GetSessionByID(ctx, p.SessionID, o.now().UnixMilli())
	if errors.Is(err, store.ErrNotFound) {
		return ErrSessionEnded
	}
	if err != nil {
		return err
	}
	if s.UserID != p.UserID {
		return ErrSessionEnded
	}
	if !o.fresh(s) {
		return ErrSessionStale
	}
	return fn()
}
