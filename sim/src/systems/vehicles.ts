import type { Sim } from '../core/sim.ts';
import type { Vehicle } from '../core/types.ts';

const LETTERS = 'ABCDFGHJKLMNPRSTVWXYZ'; // no I, O, Q (so OCR confusions are always detectable)
const MAKES = ['Toyota', 'Honda', 'Ford', 'Chevrolet', 'Nissan', 'Hyundai', 'Tesla', 'Kia', 'Jeep', 'Subaru'];
const COLORS = ['silver', 'white', 'black', 'gray', 'blue', 'red'];
const BODIES = ['sedan', 'SUV', 'pickup', 'hatchback', 'minivan'];
const STATES = ['TX', 'TX', 'TX', 'TX', 'TX', 'TX', 'LA', 'OK'];

/** Texas-style plate ABC1234, unique within the world. */
export function newPlate(sim: Sim): string {
  for (;;) {
    const p = sim.rng.letters(3, LETTERS) + sim.rng.digits(4);
    if (!sim.usedPlates.has(p)) {
      sim.usedPlates.add(p);
      return p;
    }
  }
}

export function newVehicle(sim: Sim, over: Partial<Vehicle> = {}): Vehicle {
  return {
    plate: over.plate ?? newPlate(sim),
    state: over.state ?? sim.rng.pick(STATES),
    make: over.make ?? sim.rng.pick(MAKES),
    color: over.color ?? sim.rng.pick(COLORS),
    bodyType: over.bodyType ?? sim.rng.pick(BODIES),
  };
}

// Digits that a camera or a person can plausibly confuse with each other.
const DIGIT_LOOKALIKE: Record<string, string> = {
  '8': '3', '3': '8', '6': '8', '5': '6', '1': '7', '7': '1', '0': '8', '2': '7', '4': '1', '9': '8',
};

/** A different, unused plate one look-alike digit away (for the ambiguous lost-ticket case). */
export function similarPlate(sim: Sim, plate: string): string {
  const positions = [3, 4, 5, 6];
  for (let tries = 0; tries < 20; tries++) {
    const i = sim.rng.pick(positions);
    const p = plate.slice(0, i) + DIGIT_LOOKALIKE[plate[i]] + plate.slice(i + 1);
    if (!sim.usedPlates.has(p)) {
      sim.usedPlates.add(p);
      return p;
    }
  }
  return newPlate(sim);
}

export function describe(v: Vehicle): string {
  return `${v.color} ${v.make} ${v.bodyType}`;
}
