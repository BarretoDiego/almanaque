package agenda

import (
	"encoding/json"
	"strings"
	"time"
	_ "time/tzdata"

	rrule "github.com/teambition/rrule-go"
)

func parseTime(s string) (time.Time, error) {
	if len(s) == 10 {
		return time.Parse(time.DateOnly, s)
	}
	return time.Parse(time.RFC3339Nano, s)
}
func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func overlaps(item resource, from, until time.Time) bool {
	start, err := parseTime(item.Start)
	if err != nil {
		return false
	}
	end, err := parseTime(item.End)
	if err != nil {
		return false
	}
	duration := time.Minute
	if item.AllDay {
		duration = 24 * time.Hour
	}
	if end.Sub(start) > duration {
		duration = end.Sub(start)
	}
	matches := func(candidate time.Time) bool {
		return candidate.Add(duration).After(from) && !candidate.After(until)
	}
	var exdates []string
	_ = json.Unmarshal([]byte(item.Exdates), &exdates)
	excluded := func(candidate time.Time) bool {
		for _, raw := range exdates {
			if item.AllDay {
				if strings.HasPrefix(raw, candidate.UTC().Format(time.DateOnly)) {
					return true
				}
			} else if ex, err := parseTime(raw); err == nil && ex.Equal(candidate) {
				return true
			}
		}
		return false
	}
	if item.RRule == nil || *item.RRule == "" {
		return matches(start) && !excluded(start)
	}
	loc := time.UTC
	if !item.AllDay && item.Timezone != "" {
		if zone, err := time.LoadLocation(item.Timezone); err == nil {
			loc = zone
		}
	}
	opt, err := rrule.StrToROptionInLocation(strings.ToUpper(*item.RRule), loc)
	if err != nil || opt.Freq > rrule.DAILY {
		return matches(start)
	}
	opt.Dtstart = start.In(loc)
	rule, err := rrule.NewRRule(*opt)
	if err != nil {
		return matches(start)
	}
	next := rule.Iterator()
	for current, ok := next(); ok && !current.After(until); current, ok = next() {
		if matches(current) && !excluded(current) {
			return true
		}
	}
	return false
}
