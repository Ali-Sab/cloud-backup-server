package auth

import (
	"sync"
	"time"
)

// limiter is one global token bucket. Requests reach the server from the nginx address,
// so per-IP keys would not tell clients apart.
type limiter struct {
	mu                     sync.Mutex
	tokens, rate, capacity float64 // rate in tokens per second
	last                   time.Time
}

func newLimiter(perMinute, burst int) *limiter {
	return &limiter{tokens: float64(burst), capacity: float64(burst), rate: float64(perMinute) / 60}
}

func (l *limiter) allow(now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.last.IsZero() {
		l.last = now
	}
	// A clock step back adds no tokens.
	elapsed := max(now.Sub(l.last).Seconds(), 0)
	l.tokens = min(l.capacity, l.tokens+elapsed*l.rate)
	l.last = now
	if l.tokens >= 1 {
		l.tokens--
		return true
	}
	return false
}
