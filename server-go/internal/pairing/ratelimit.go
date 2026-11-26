package pairing

import (
	"sync"
	"time"
)

// SlidingWindowRateLimiter tracks per-key request timestamps inside a sliding window.
type SlidingWindowRateLimiter struct {
	Max    int
	Window time.Duration

	now  func() time.Time
	mu   sync.Mutex
	hits map[string][]time.Time
}

// NewSlidingWindowRateLimiter constructs a SlidingWindowRateLimiter.
// If now is nil, time.Now is used.
func NewSlidingWindowRateLimiter(max int, window time.Duration, now func() time.Time) *SlidingWindowRateLimiter {
	if now == nil {
		now = time.Now
	}
	return &SlidingWindowRateLimiter{
		Max:    max,
		Window: window,
		now:    now,
		hits:   make(map[string][]time.Time),
	}
}

// Allow records a hit for key and returns true if within the rate limit.
func (l *SlidingWindowRateLimiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	t := l.now()
	existing := l.hits[key]
	kept := existing[:0]
	for _, ts := range existing {
		if t.Sub(ts) < l.Window {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= l.Max {
		l.hits[key] = kept
		return false
	}
	kept = append(kept, t)
	l.hits[key] = kept

	if len(l.hits) > 10_000 {
		for k, v := range l.hits {
			allExpired := true
			for _, ts := range v {
				if t.Sub(ts) < l.Window {
					allExpired = false
					break
				}
			}
			if allExpired {
				delete(l.hits, k)
			}
		}
	}
	return true
}
