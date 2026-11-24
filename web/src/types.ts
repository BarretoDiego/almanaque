export type CalendarViewMode = "month" | "week" | "day" | "agenda";
export type MainTab = "calendar" | "contacts" | "sync" | "about";

export interface CalendarItem {
  id: string;
  ownerId: string;
  ownerUsername?: string;
  slug: string;
  name: string;
  description: string;
  color: string;
  timezone: string;
  permission?: "owner" | "write" | "read";
}

export interface EventOccurrence {
  eventId: string;
  calendarId: string;
  calendarName?: string;
  calendarColor?: string;
  uid: string;
  occurrenceId: string;
  summary: string;
  description: string;
  location: string;
  start: string;
  end: string;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  alarms: Array<{ triggerMinutesBefore: number; action: "DISPLAY" | "AUDIO"; description?: string }>;
  attendees: Array<{ email: string; name?: string; partstat?: string }>;
  organizer: string | null;
  status: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
  source: "event" | "birthday" | "caderno";
  readOnly?: boolean;
}

export interface ContactItem {
  id: string;
  uid: string;
  fullName: string;
  givenName: string;
  familyName: string;
  nickname: string;
  org: string;
  title: string;
  emails: Array<{ type: string; value: string }>;
  phones: Array<{ type: string; value: string }>;
  addresses: Array<{ type: string; street?: string; city?: string; region?: string; postalCode?: string; country?: string }>;
  birthday: string | null;
  groups: string[];
  note: string;
  photoDataUri: string | null;
}

export interface DavPasswordItem {
  id: string;
  label: string;
  username: string;
  scopes: string;
  revokedAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PairedDeviceItem {
  id: string;
  username: string;
  name: string;
  platform: string;
  role: "owner" | "friend";
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface PendingPairClaim {
  requestId: string;
  device: string;
  platform: string;
  code: string;
  formattedCode: string;
  expiresAt: string;
}

export interface CalendarShareItem {
  id: string;
  calendarId: string;
  sharedWithUserId: string;
  sharedWithUsername?: string;
  sharedWithDisplayName?: string;
  permission: "read" | "write";
  createdAt: string;
}

export interface ConnectionConfig {
  mode: "demo" | "server";
  serverUrl: string;
  token: string;
  serverName: string;
  username: string;
  role: "owner" | "friend";
}
