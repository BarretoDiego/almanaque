package agenda

import (
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const davHeader = "1, 2, 3, access-control, calendar-access, addressbook"
const namespaces = `xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CR="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/" xmlns:A="http://apple.com/ns/ical/"`

var xmlEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "\"", "&quot;")

func escapeXML(raw string) string { return xmlEscaper.Replace(raw) }

func segment(raw string) string {
	encoded := url.QueryEscape(raw)
	return strings.ReplaceAll(encoded, "+", "%20")
}

func tag(name, raw string) string {
	return "<" + name + ">" + raw + "</" + name + ">"
}
func textTag(name, text string) string { return tag(name, escapeXML(text)) }
func href(raw string) string           { return textTag("D:href", raw) }

func propResponse(path, props string) string {
	return tag("D:response", href(path)+tag("D:propstat", tag("D:prop", props)+textTag("D:status", "HTTP/1.1 200 OK")))
}

func missingResponse(path string) string {
	return tag("D:response", href(path)+textTag("D:status", "HTTP/1.1 404 Not Found"))
}

func sendXML(w http.ResponseWriter, status int, body string) {
	payload := "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" + body
	w.Header().Set("DAV", davHeader)
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
	w.WriteHeader(status)
	_, _ = io.WriteString(w, payload)
}

func multiStatus(w http.ResponseWriter, responses []string, token string) {
	body := strings.Join(responses, "\n")
	if token != "" {
		body += textTag("D:sync-token", token)
	}
	sendXML(w, 207, "<D:multistatus "+namespaces+">"+body+"</D:multistatus>")
}

func collectionPath(c collection) string {
	namespace := "addressbooks"
	if c.Calendar {
		namespace = "calendars"
	}
	return "/dav/" + namespace + "/" + segment(c.Owner) + "/" + segment(c.Slug) + "/"
}

func eventPath(c collection, r resource) string {
	return collectionPath(c) + segment(r.Name) + suffix(c)
}

func suffix(c collection) string {
	if c.Calendar {
		return ".ics"
	}
	return ".vcf"
}

func davPrivileges(write bool) string {
	privileges := "<D:privilege><D:read/></D:privilege>"
	if write {
		for _, name := range []string{"write", "write-content", "bind", "unbind"} {
			privileges += tag("D:privilege", "<D:"+name+"/>")
		}
	}
	return tag("D:current-user-privilege-set", privileges)
}

func collectionResponse(c collection, childAtHome bool) string {
	props := textTag("D:displayname", c.Name) + textTag("CS:getctag", c.CTag) + textTag("D:sync-token", c.SyncToken)
	kind := "CR:addressbook"
	reports := []string{"D:sync-collection", "CR:addressbook-query", "CR:addressbook-multiget"}
	if c.Calendar {
		kind = "C:calendar"
		reports = []string{"D:sync-collection", "C:calendar-query", "C:calendar-multiget"}
		props += textTag("C:calendar-description", c.Description) + textTag("A:calendar-color", c.Color)
		props += `<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>`
	} else if childAtHome {
		props += textTag("CR:addressbook-description", c.Description)
		props += `<CR:supported-address-data><CR:address-data-type content-type="text/vcard" version="4.0"/><CR:address-data-type content-type="text/vcard" version="3.0"/></CR:supported-address-data>`
	}
	reportProps := ""
	for _, report := range reports {
		reportProps += tag("D:supported-report", tag("D:report", "<"+report+"/>"))
	}
	props += tag("D:supported-report-set", reportProps) + davPrivileges(c.writable())
	return propResponse(collectionPath(c), tag("D:resourcetype", "<D:collection/><"+kind+"/>")+props)
}

func resourceResponse(c collection, item resource, includePayload bool) string {
	media, data := "text/vcard; charset=utf-8", "CR:address-data"
	if c.Calendar {
		media, data = "text/calendar; charset=utf-8; component=vevent", "C:calendar-data"
	}
	props := "<D:resourcetype/>" + textTag("D:getetag", item.ETag) + textTag("D:getcontenttype", media)
	if includePayload {
		props += textTag(data, item.Payload)
	}
	return propResponse(eventPath(c, item), props)
}

type requestXML struct {
	root        string
	hrefs       []string
	text        map[string]string
	presence    map[string]bool
	from, until time.Time
}

func parseRequestXML(w http.ResponseWriter, r *http.Request) (requestXML, error) {
	parsed := requestXML{text: map[string]string{}, presence: map[string]bool{},
		from: time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC), until: time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)}
	body := http.MaxBytesReader(w, r.Body, 8<<20)
	dec := xml.NewDecoder(body)
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			return parsed, nil
		}
		if err != nil {
			return parsed, err
		}
		el, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		name := strings.ToLower(el.Name.Local)
		if parsed.root == "" {
			parsed.root = name
		}
		parsed.presence[name] = true
		switch name {
		case "href", "sync-token", "displayname", "calendar-color", "calendar-description", "addressbook-description":
			var text string
			if err := dec.DecodeElement(&text, &el); err != nil {
				return parsed, err
			}
			text = strings.TrimSpace(text)
			parsed.text[name] = text
			if name == "href" {
				parsed.hrefs = append(parsed.hrefs, text)
			}
		case "time-range":
			for _, attr := range el.Attr {
				field := strings.ToLower(attr.Name.Local)
				if field != "start" && field != "end" {
					continue
				}
				value, err := parseRangeDate(attr.Value)
				if err != nil {
					return parsed, fmt.Errorf("invalid %s time range: %w", field, err)
				}
				if field == "start" {
					parsed.from = value
				} else {
					parsed.until = value
				}
			}
		}
	}
}

func parseRangeDate(text string) (time.Time, error) {
	return time.Parse("20060102T150405", strings.TrimSuffix(strings.ToUpper(strings.TrimSpace(text)), "Z"))
}
