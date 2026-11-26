package agenda

import (
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

var (
	icalUnfold      = strings.NewReplacer("\r\n", "\n", "\r", "\n")
	textUnescape    = strings.NewReplacer("\\n", "\n", "\\N", "\n", "\\,", ",", "\\;", ";", "\\\\", "\\")
	durationPattern = regexp.MustCompile(`(?i)^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$`)
)

func contentLines(raw string) []string {
	out := []string{}
	for _, line := range strings.Split(icalUnfold.Replace(raw), "\n") {
		if line == "" {
			continue
		}
		if len(out) > 0 && (line[0] == ' ' || line[0] == '\t') {
			out[len(out)-1] += line[1:]
		} else {
			out = append(out, line)
		}
	}
	return out
}

type property struct {
	name, value string
	params      map[string]string
}

func parseProperty(line string) property {
	quote := false
	fields := []string{}
	start := 0
	for i, char := range line {
		if char == '"' {
			quote = !quote
			continue
		}
		if quote {
			continue
		}
		switch char {
		case ';':
			fields = append(fields, line[start:i])
			start = i + 1
		case ':':
			fields = append(fields, line[start:i])
			name := fields[0]
			if index := strings.LastIndexByte(name, '.'); index >= 0 {
				name = name[index+1:]
			}
			p := property{name: strings.ToUpper(name), value: line[i+1:], params: map[string]string{}}
			for _, field := range fields[1:] {
				key, value, ok := strings.Cut(field, "=")
				if !ok {
					p.params["TYPE"] = field
				} else {
					p.params[strings.ToUpper(key)] = strings.Trim(value, `"`)
				}
			}
			return p
		}
	}
	return property{}
}

func parseDuration(raw string) (time.Duration, bool) {
	m := durationPattern.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return 0, false
	}
	components := []time.Duration{7 * 24 * time.Hour, 24 * time.Hour, time.Hour, time.Minute, time.Second}
	var result time.Duration
	// A malformed value should fall back to the legacy default. Limit the
	// parse to the representable duration before multiplying.
	for i, unit := range components {
		if m[i+2] == "" {
			continue
		}
		n, err := strconv.ParseUint(m[i+2], 10, 31)
		if err != nil || n > uint64((time.Duration(1<<63-1)-result)/unit) {
			return 0, false
		}
		result += time.Duration(n) * unit
	}
	if m[1] != "" {
		result = -result
	}
	return result, true
}

func calendarTime(p property) (time.Time, bool, string, error) {
	raw := strings.TrimSpace(p.value)
	if len(raw) == 8 || strings.EqualFold(p.params["VALUE"], "DATE") {
		t, err := time.Parse("20060102", raw)
		return t, true, "UTC", err
	}
	loc := time.UTC
	tz := p.params["TZID"]
	if tz != "" {
		if found, err := time.LoadLocation(tz); err == nil {
			loc = found
		}
	}
	if strings.HasSuffix(strings.ToUpper(raw), "Z") {
		loc = time.UTC
		raw = raw[:len(raw)-1]
	}
	for _, format := range []string{"20060102T150405", "20060102T1504"} {
		if t, err := time.ParseInLocation(format, raw, loc); err == nil {
			return t, false, loc.String(), nil
		}
	}
	t, err := parseTime(raw)
	return t, false, loc.String(), err
}

type alarm struct {
	Action      string `json:"action"`
	Minutes     int    `json:"triggerMinutesBefore"`
	Description string `json:"description,omitempty"`
}

type attendee struct {
	Email    string `json:"email"`
	Name     string `json:"name,omitempty"`
	Partstat string `json:"partstat"`
	Role     string `json:"role"`
}

type eventFields struct {
	UID, Summary, Description, Location, Start, End, Timezone, Status string
	AllDay                                                            bool
	RRule, Organizer                                                  *string
	Exdates                                                           []string
	Alarms                                                            []alarm
	Attendees                                                         []attendee
	Sequence                                                          int
}

func withoutPrefix(value, prefix string) string {
	if len(value) >= len(prefix) && strings.EqualFold(value[:len(prefix)], prefix) {
		return value[len(prefix):]
	}
	return value
}

func parseEvent(raw string) (eventFields, error) {
	var ev eventFields
	var inEvent bool
	var activeAlarm *alarm
	var duration string
	for _, line := range contentLines(raw) {
		switch strings.ToUpper(strings.TrimSpace(line)) {
		case "BEGIN:VEVENT":
			ev = eventFields{Status: "CONFIRMED", Timezone: "UTC", Exdates: []string{}, Alarms: []alarm{}, Attendees: []attendee{}}
			duration = ""
			inEvent, activeAlarm = true, nil
			continue
		case "END:VEVENT":
			inEvent, activeAlarm = false, nil
			if ev.Start == "" {
				continue
			}
			if ev.UID == "" {
				ev.UID = uuid.NewString() + "@agenda.suite"
			}
			if ev.Summary == "" {
				ev.Summary = "(Sem título)"
			}
			if ev.End == "" {
				start, _ := parseTime(ev.Start)
				d := time.Hour
				if ev.AllDay {
					d = 24 * time.Hour
				}
				if duration != "" {
					d = time.Hour
					if parsed, ok := parseDuration(duration); ok {
						d = parsed
					}
				}
				ev.End = iso(start.Add(d))
			}
			return ev, nil
		}
		if !inEvent {
			continue
		}
		switch strings.ToUpper(strings.TrimSpace(line)) {
		case "BEGIN:VALARM":
			activeAlarm = &alarm{Action: "DISPLAY", Minutes: 15}
			continue
		case "END:VALARM":
			if activeAlarm != nil {
				ev.Alarms = append(ev.Alarms, *activeAlarm)
				activeAlarm = nil
			}
			continue
		}
		p := parseProperty(line)
		if activeAlarm != nil {
			switch p.name {
			case "ACTION":
				if strings.EqualFold(p.value, "AUDIO") {
					activeAlarm.Action = "AUDIO"
				}
			case "TRIGGER":
				if d, ok := parseDuration(p.value); ok {
					if d < 0 {
						d = -d
					}
					activeAlarm.Minutes = int(d / time.Minute)
					if d%time.Minute >= 30*time.Second {
						activeAlarm.Minutes++
					}
				}
			case "DESCRIPTION":
				activeAlarm.Description = textUnescape.Replace(p.value)
			}
			continue
		}
		switch p.name {
		case "UID":
			ev.UID = strings.TrimSpace(p.value)
		case "SUMMARY":
			ev.Summary = textUnescape.Replace(p.value)
		case "DESCRIPTION":
			ev.Description = textUnescape.Replace(p.value)
		case "LOCATION":
			ev.Location = textUnescape.Replace(p.value)
		case "DTSTART", "DTEND":
			if date, allDay, tz, err := calendarTime(p); err == nil {
				if p.name == "DTSTART" {
					ev.Start, ev.AllDay, ev.Timezone = iso(date), allDay, tz
				} else {
					ev.End = iso(date)
				}
			}
		case "DURATION":
			duration = p.value
		case "EXDATE":
			for _, raw := range strings.Split(p.value, ",") {
				p.value = raw
				if d, _, _, err := calendarTime(p); err == nil {
					ev.Exdates = append(ev.Exdates, iso(d))
				}
			}
		case "RRULE":
			ev.RRule = ptr(strings.TrimSpace(p.value))
		case "STATUS":
			status := strings.ToUpper(strings.TrimSpace(p.value))
			if status == "CONFIRMED" || status == "TENTATIVE" || status == "CANCELLED" {
				ev.Status = status
			}
		case "SEQUENCE":
			ev.Sequence, _ = strconv.Atoi(strings.TrimSpace(p.value))
		case "ORGANIZER":
			ev.Organizer = ptr(strings.TrimSpace(withoutPrefix(p.value, "mailto:")))
		case "ATTENDEE":
			partstat, role := p.params["PARTSTAT"], p.params["ROLE"]
			if partstat == "" {
				partstat = "NEEDS-ACTION"
			}
			if role == "" {
				role = "REQ-PARTICIPANT"
			}
			ev.Attendees = append(ev.Attendees, attendee{Email: strings.TrimSpace(withoutPrefix(p.value, "mailto:")),
				Name: p.params["CN"], Partstat: partstat, Role: role})
		}
	}
	return eventFields{}, errors.New("no VEVENT with DTSTART")
}

type propertyValue struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type postalAddress struct {
	Type       string `json:"type"`
	Street     string `json:"street,omitempty"`
	City       string `json:"city,omitempty"`
	Region     string `json:"region,omitempty"`
	PostalCode string `json:"postalCode,omitempty"`
	Country    string `json:"country,omitempty"`
}

type contactFields struct {
	UID        string          `json:"uid"`
	FullName   string          `json:"fullName"`
	GivenName  string          `json:"givenName"`
	FamilyName string          `json:"familyName"`
	Nickname   string          `json:"nickname"`
	Org        string          `json:"org"`
	Title      string          `json:"title"`
	Note       string          `json:"note"`
	Emails     []propertyValue `json:"emails"`
	Phones     []propertyValue `json:"phones"`
	Addresses  []postalAddress `json:"addresses"`
	Groups     []string        `json:"groups"`
	Birthday   *string         `json:"birthday"`
	Photo      *string         `json:"photoDataUri"`
}

func parseBirthday(raw string) *string {
	raw = strings.TrimSpace(raw)
	for _, layout := range []string{"20060102", "2006-01-02"} {
		if d, err := time.Parse(layout, raw); err == nil {
			return ptr(d.Format(time.DateOnly))
		}
	}
	for _, layout := range []string{"--0102", "--01-02"} {
		if d, err := time.Parse(layout, raw); err == nil {
			return ptr(d.Format("--01-02"))
		}
	}
	return nil
}

func parseContact(raw string) (contactFields, error) {
	inCard := false
	var card contactFields
	for _, line := range contentLines(raw) {
		switch strings.ToUpper(strings.TrimSpace(line)) {
		case "BEGIN:VCARD":
			card = contactFields{Emails: []propertyValue{}, Phones: []propertyValue{}, Addresses: []postalAddress{}, Groups: []string{}}
			inCard = true
			continue
		case "END:VCARD":
			if !inCard {
				continue
			}
			if card.UID == "" {
				card.UID = uuid.NewString() + "@agenda.suite"
			}
			if card.FullName == "" {
				card.FullName = strings.TrimSpace(card.GivenName + " " + card.FamilyName)
			}
			if card.FullName == "" && len(card.Emails) > 0 {
				card.FullName = card.Emails[0].Value
			}
			if card.FullName == "" {
				card.FullName = "Sem Nome"
			}
			return card, nil
		}
		if !inCard {
			continue
		}
		p := parseProperty(line)
		value := strings.TrimSpace(textUnescape.Replace(p.value))
		label := strings.ToLower(p.params["TYPE"])
		if label == "other" {
			label = ""
		}
		parts := strings.Split(p.value, ";")
		get := func(index int) string {
			if index >= len(parts) {
				return ""
			}
			return strings.TrimSpace(textUnescape.Replace(parts[index]))
		}
		switch p.name {
		case "UID":
			card.UID = strings.TrimSpace(withoutPrefix(p.value, "urn:uuid:"))
		case "FN":
			card.FullName = value
		case "N":
			card.FamilyName, card.GivenName = get(0), get(1)
		case "NICKNAME":
			card.Nickname = value
		case "ORG":
			card.Org = get(0)
		case "TITLE":
			card.Title = value
		case "NOTE":
			card.Note = textUnescape.Replace(p.value)
		case "BDAY":
			card.Birthday = parseBirthday(p.value)
		case "EMAIL":
			if label == "" {
				label = "home"
			}
			if value != "" {
				card.Emails = append(card.Emails, propertyValue{Type: label, Value: value})
			}
		case "TEL":
			if label == "" {
				label = "cell"
			}
			if value != "" {
				card.Phones = append(card.Phones, propertyValue{Type: label, Value: withoutPrefix(value, "tel:")})
			}
		case "ADR":
			if label == "" {
				label = "home"
			}
			card.Addresses = append(card.Addresses, postalAddress{Type: label, Street: get(2), City: get(3), Region: get(4), PostalCode: get(5), Country: get(6)})
		case "CATEGORIES":
			for _, part := range strings.Split(p.value, ",") {
				group := strings.TrimSpace(textUnescape.Replace(part))
				if group != "" && !slices.Contains(card.Groups, group) {
					card.Groups = append(card.Groups, group)
				}
			}
		case "PHOTO":
			if value == "" {
				continue
			}
			if strings.HasPrefix(value, "data:") || strings.HasPrefix(value, "http") {
				card.Photo = ptr(value)
				continue
			}
			media := p.params["MEDIATYPE"]
			if media == "" {
				parts := strings.Split(label, ",")
				subtype := parts[0]
				if subtype == "" {
					subtype = "jpeg"
				}
				media = "image/" + subtype
			}
			card.Photo = ptr("data:" + media + ";base64," + value)
		}
	}
	return contactFields{}, errors.New("no VCARD")
}
