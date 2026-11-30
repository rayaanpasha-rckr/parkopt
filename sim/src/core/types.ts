// World model. Mirrors the systems named in the POC plan: DESIGNA lanes/devices, Abacus sessions,
// LPR, the exit mock card reader + processor, Contract Parker, the intercom and PHQ manager paging.
// Fields starting with `_sim` are simulator internals (hidden truth / fault switches) and are
// stripped from every API/CLI read.

import type { Stamp } from './clock.ts';

export type Profile = 'lab' | 'site';
export type Direction = 'ENTRY' | 'EXIT';
export type UseCase = 'UC01' | 'UC02' | 'UC03' | 'UC04' | 'UC05';

// ---------- Facility & devices ----------
export interface Lane {
  laneId: string;
  direction: Direction;
  name: string;
  barrierId: string;
  lprCameraId: string;
  loopId: string;
  intercomStationId: string;
  ticketDeviceId: string; // dispenser at entry, reader at exit
  credentialReaderId: string;
  cardReaderId: string | null; // mock card reader, exit only
}

export interface IntercomStation {
  stationId: string;
  configuredLaneId: string; // what the configuration says; may be wrong (UC05)
  description: string;
}

export interface Facility {
  siteId: string;
  name: string;
  profile: Profile;
  tz: string;
  lanes: Lane[];
  intercomStations: IntercomStation[];
  notes: string[];
}

export type DeviceType =
  | 'BARRIER'
  | 'LPR_CAMERA'
  | 'LOOP_DETECTOR'
  | 'INTERCOM'
  | 'TICKET_DISPENSER'
  | 'TICKET_READER'
  | 'CREDENTIAL_READER'
  | 'MOCK_CARD_READER';

export interface Device {
  deviceId: string;
  type: DeviceType;
  laneId: string;
  status: 'OK' | 'DEGRADED' | 'FAULT' | 'OFFLINE';
  firmware: string;
  health: Record<string, unknown>;
  _simFault: 'ACK_NO_PASSAGE' | 'NACK' | null;
}

export interface Vehicle {
  plate: string;
  state: string;
  make: string;
  color: string;
  bodyType: string;
}

// ---------- Abacus-like parking sessions ----------
export interface HistoryEntry {
  at: Stamp;
  change: string;
  by: string;
}

export type SessionStatus = 'OPEN' | 'PAID' | 'CLOSED';

export interface ParkingSession {
  sessionId: string; // canonical ParkingSessionID
  cardUid: string; // DESIGNA CardUID (canonical media id)
  carrierId: string; // CardCarrierID (printed / operator display)
  carrierType: 'TICKET' | 'MONTHLY_CARD';
  plate: string | null;
  plateState: string | null;
  entryLaneId: string;
  entryAt: Stamp;
  exitLaneId: string | null;
  exitAt: Stamp | null;
  status: SessionStatus;
  feeCents: number | null;
  paidCents: number;
  paymentRefs: string[];
  tariffVersion: string;
  credentialId: string | null;
  lprEntryReadId: string | null;
  history: HistoryEntry[];
}

// ---------- LPR ----------
export interface LprCandidate {
  plate: string;
  confidence: number;
}

export interface LprRead {
  readId: string;
  cameraId: string;
  laneId: string;
  direction: Direction;
  at: Stamp;
  plate: string | null;
  plateState: string | null;
  confidence: number;
  candidates: LprCandidate[];
  readQuality: 'NORMAL' | 'LOW_CONFIDENCE' | 'NO_READ';
  vehicleDescriptor: string;
  imageRef: string;
  imageCaption: string; // text stand-in for the image: what a human reviewer would see
  linkedSessionId: string | null;
}

// ---------- Payments (mock card reader + processor ledger) ----------
export type ReaderResult = 'SUCCESS' | 'DECLINE' | 'TIMEOUT' | 'DUPLICATE_RESPONSE' | 'PENDING';

export interface Payment {
  paymentId: string;
  processorRef: string;
  token: string; // processor token only; never card numbers
  cardBrand: string;
  cardLast4: string;
  paymentType: number; // 0 = cash; 150-154 non-cash POS tenders (sim mapping)
  amountCents: number;
  currency: 'USD';
  laneId: string;
  readerId: string;
  sessionIdSent: string;
  attemptAt: Stamp;
  readerResult: ReaderResult; // what the lane/customer saw
  processor: {
    authState: 'APPROVED' | 'DECLINED';
    captureState: 'CAPTURED' | 'NOT_CAPTURED';
    responseCode: string;
    duplicateSuspected: boolean;
  };
  parcs: { posted: boolean; postedAt: Stamp | null; sessionId: string | null };
  receiptId: string | null;
  label: string;
  _simVisibleFromMs: number; // processor status not queryable before this (delayed outcome)
}

// ---------- Contract Parker ----------
export interface CpAccount {
  accountId: string;
  name: string;
  type: 'INDIVIDUAL' | 'CORPORATE';
  contactRef: string;
}

export type RightStatus = 'VALID' | 'EXPIRED' | 'SUSPENDED' | 'TERMINATED';

export interface CpContract {
  contractId: string;
  accountId: string;
  productCode: string;
  credentialIds: string[];
  vehicles: Vehicle[];
  rightStatus: RightStatus;
  statusReason: string | null;
  statusSince: string | null;
  effectiveFrom: string;
  effectiveTo: string;
  billingStatus: 'ACTIVE' | 'PAST_DUE' | 'TERMINATED' | 'ENDED';
  monthlyRateCents: number;
  lastModifiedAt: Stamp;
}

export interface CpCredential {
  credentialId: string;
  cardUid: string;
  carrierId: string;
  carrierType: 'MONTHLY_CARD';
  contractIds: string[];
  apbState: 'IN' | 'OUT' | 'NEUTRAL';
  apbUpdatedAt: Stamp | null;
}

/** The lane controllers' local copy of rights, synced from Contract Parker. Can go stale (UC04). */
export interface LaneCacheRow {
  credentialId: string;
  contractId: string;
  cachedRightStatus: RightStatus;
  cachedEffectiveTo: string;
  syncedAt: Stamp;
}

// ---------- Gate ----------
export interface BarrierCommand {
  commandId: string;
  actionId: string | null;
  laneId: string;
  barrierId: string;
  requestedBy: string;
  approvedBy: string | null;
  reason: string;
  requestedAt: Stamp;
  ack: { result: 'ACK' | 'NACK'; at: Stamp };
  passageIds: string[];
}

export interface Passage {
  passageId: string;
  loopId: string;
  laneId: string;
  direction: Direction;
  at: Stamp;
  commandId: string | null;
}

// ---------- Intercom ----------
export interface TranscriptLine {
  offsetSec: number;
  speaker: 'CALLER' | 'SYSTEM_NOTE';
  text: string;
}

export interface Call {
  callId: string;
  stationId: string;
  configuredLaneId: string;
  startedAt: Stamp;
  endedAt: Stamp;
  channel: 'INTERCOM';
  mediaRef: string;
  transcript: TranscriptLine[];
}

// ---------- Staff / PHQ paging ----------
export type StaffRole =
  | 'MANAGER_PRIMARY'
  | 'MANAGER_BACKUP'
  | 'ACCOUNT_TEAM'
  | 'FINANCE'
  | 'SITE_AUTHORITY';

export interface StaffMember {
  staffId: string;
  name: string;
  role: StaffRole;
  shift: { start: string; end: string };
  channel: 'PHQ_CONSOLE' | 'PHONE' | 'WORK_QUEUE';
  responseSec: number | null;
  _simUnavailable: { fromMs: number; toMs: number; reason: string }[];
}

export interface Page {
  pageId: string;
  actionId: string;
  staffId: string;
  caseRef: string;
  message: string;
  sentAt: Stamp;
  deliveredAt: Stamp;
  _simAckAtMs: number | null;
}

// ---------- Misc ----------
export interface Tariff {
  tariffVersion: string;
  currency: 'USD';
  graceMinutes: number;
  ratePerHourCents: number;
  dailyMaxCents: number;
  lostTicketFeeCents: number;
  lostTicketPolicy: string;
  discountRules: { type: number; unit: string; note: string }[];
  notes: string[];
}

export interface ActionRecord {
  actionId: string;
  kind: string;
  at: Stamp;
  request: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface SimEvent {
  eventId: string; // envelope id (unique per delivery)
  sourceEventId: string; // id at the source; duplicates share it
  type: string;
  source: string;
  laneId: string | null;
  occurredAt: Stamp;
  ingestedAt: Stamp;
  refs: Record<string, string>;
  data: Record<string, unknown>;
}

export interface World {
  meta: {
    simVersion: string;
    label: string;
    seed: number;
    profile: Profile;
    businessDate: string;
    tz: string;
    now: Stamp;
    phase: 'SEEDING' | 'RUNTIME';
    counters: Record<string, number>;
  };
  facility: Facility;
  devices: Device[];
  tariff: Tariff;
  sessions: ParkingSession[];
  lprReads: LprRead[];
  payments: Payment[];
  contractParker: {
    accounts: CpAccount[];
    contracts: CpContract[];
    credentials: CpCredential[];
    laneCache: LaneCacheRow[];
  };
  gate: { commands: BarrierCommand[]; passages: Passage[] };
  calls: Call[];
  staff: StaffMember[];
  pages: Page[];
  actions: ActionRecord[];
  events: SimEvent[];
}
