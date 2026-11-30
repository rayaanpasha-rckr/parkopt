import type { Device, DeviceType, Direction, Facility, Lane, Profile } from '../core/types.ts';

type LaneDef = [laneId: string, direction: Direction, code: string, name: string];

const LAB_LANES: LaneDef[] = [
  ['HOU-LAB-ENTRY-01', 'ENTRY', 'E01', 'Houston lab entry 01'],
  ['HOU-LAB-EXIT-01', 'EXIT', 'X01', 'Houston lab exit 01'],
];

const SITE_LANES: LaneDef[] = [
  ['POC-ENTRY-01', 'ENTRY', 'E01', 'POC site entry 01'],
  ['POC-ENTRY-02', 'ENTRY', 'E02', 'POC site entry 02'],
  ['POC-EXIT-01', 'EXIT', 'X01', 'POC site exit 01'],
  ['POC-EXIT-02', 'EXIT', 'X02', 'POC site exit 02'],
];

export function buildFacility(profile: Profile, tz: string): { facility: Facility; devices: Device[] } {
  const defs = profile === 'lab' ? LAB_LANES : SITE_LANES;
  const lanes: Lane[] = defs.map(([laneId, direction, code, name]) => ({
    laneId,
    direction,
    name,
    barrierId: `BAR-${code}`,
    lprCameraId: `LPR-${code}`,
    loopId: `LOOP-${code}`,
    intercomStationId: `ICM-${code}`,
    ticketDeviceId: direction === 'ENTRY' ? `TKD-${code}` : `TKR-${code}`,
    credentialReaderId: `CRR-${code}`,
    cardReaderId: direction === 'EXIT' ? `MCR-${code}` : null,
  }));

  const devices: Device[] = [];
  const add = (deviceId: string, type: DeviceType, laneId: string) =>
    devices.push({ deviceId, type, laneId, status: 'OK', firmware: 'sim-1.0.0', health: {}, _simFault: null });
  for (const l of lanes) {
    add(l.barrierId, 'BARRIER', l.laneId);
    add(l.lprCameraId, 'LPR_CAMERA', l.laneId);
    add(l.loopId, 'LOOP_DETECTOR', l.laneId);
    add(l.intercomStationId, 'INTERCOM', l.laneId);
    add(l.ticketDeviceId, l.direction === 'ENTRY' ? 'TICKET_DISPENSER' : 'TICKET_READER', l.laneId);
    add(l.credentialReaderId, 'CREDENTIAL_READER', l.laneId);
    if (l.cardReaderId) add(l.cardReaderId, 'MOCK_CARD_READER', l.laneId);
  }

  const facility: Facility = {
    siteId: profile === 'lab' ? 'HOU-LAB' : 'POC-SITE',
    name: profile === 'lab' ? 'DESIGNA Houston lab (simulated)' : 'POC facility (simulated; real location TBD)',
    profile,
    tz,
    lanes,
    intercomStations: lanes.map((l) => ({
      stationId: l.intercomStationId,
      configuredLaneId: l.laneId,
      description: `Intercom at ${l.name}`,
    })),
    notes:
      profile === 'lab'
        ? ['Matches the plan body: one entry + one exit lane; exit has a mock credit card reader.']
        : ['Matches the assumed live POC: two entry + two exit lanes, transient and monthly parkers.'],
  };
  return { facility, devices };
}

export function lanesBy(facility: Facility, direction: Direction): Lane[] {
  return facility.lanes.filter((l) => l.direction === direction);
}

export function laneById(facility: Facility, laneId: string): Lane {
  const l = facility.lanes.find((x) => x.laneId === laneId);
  if (!l) throw new Error(`Unknown lane ${laneId}`);
  return l;
}
