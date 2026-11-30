import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { CommandAckSchema, Position, type CommandAck } from '@apiscloud/libs';

import type { Fleet } from './fleet';
import { distanceKm } from './gps-generator';
import type { GeoPoint, VehicleState } from './types';

interface Receipt {
  ack: CommandAck;
  destination?: GeoPoint;
  pending: boolean;
}

export class CommandExecution {
  private readonly receipts = new Map<string, Receipt>();
  private readonly active = new Map<string, string>();

  constructor(
    private readonly fleet: Fleet,
    private readonly file?: string,
  ) {
    if (!file) return;
    let stored: string;
    try {
      stored = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const records = JSON.parse(stored) as Receipt[];
    for (const entry of records) {
      const ack = CommandAckSchema.parse(entry.ack);
      const destination = entry.destination && Position.parse(entry.destination);
      this.receipts.set(ack.command_id, { ack, destination, pending: entry.pending });
      if (ack.status === 'accepted' && destination) {
        this.active.set(ack.vehicle_id, ack.command_id);
        this.fleet.get(ack.vehicle_id)?.setDestination(destination);
      }
    }
  }

  receive(topic: string, prefix: string, raw: Buffer): void {
    let command;
    try {
      command = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    const parsed = CommandAckSchema.safeParse({
      ...command,
      type: 'command_ack',
      status: 'accepted',
    });
    if (!parsed.success || topic !== prefix + parsed.data.vehicle_id) return;

    const ack = parsed.data;
    const vehicle = this.fleet.get(ack.vehicle_id);
    if (!vehicle) return;
    const prior = this.receipts.get(ack.command_id);
    if (prior) {
      if (prior.ack.vehicle_id === ack.vehicle_id && !prior.pending) {
        this.commit([{ ...prior, pending: true }]);
      }
      return;
    }

    if (command.command_type === 'cancel') {
      const targetId = command.payload?.target_command_id;
      const target = typeof targetId === 'string' ? this.receipts.get(targetId) : undefined;
      if (
        typeof targetId !== 'string' ||
        targetId.length === 0 ||
        targetId.length > 128 ||
        targetId === ack.command_id ||
        (target &&
          (target.ack.vehicle_id !== ack.vehicle_id ||
            !['accepted', 'cancelled'].includes(target.ack.status)))
      ) {
        this.commit([{ ack: { ...ack, status: 'rejected' }, pending: true }]);
        return;
      }

      // Tombstone cancellation arriving before the original command.
      this.commit([
        { ack: { ...ack, command_id: targetId, status: 'cancelled' }, pending: true },
        { ack: { ...ack, status: 'completed' }, pending: true },
      ]);
      if (this.active.get(ack.vehicle_id) === targetId) {
        vehicle.clearDestination();
        this.active.delete(ack.vehicle_id);
      }
      return;
    }

    const expiry = command.payload?.expires_at;
    if (expiry !== undefined && (!Number.isSafeInteger(expiry) || expiry * 1000 <= Date.now())) {
      this.commit([{ ack: { ...ack, status: 'rejected' }, pending: true }]);
      return;
    }
    const destination = Position.safeParse(command.payload?.destination ?? command.payload?.origin);
    if (
      command.command_type !== 'dispatch' ||
      !destination.success ||
      this.active.has(ack.vehicle_id)
    ) {
      this.commit([{ ack: { ...ack, status: 'rejected' }, pending: true }]);
      return;
    }

    this.commit([{ ack, destination: destination.data, pending: true }]);
    this.active.set(ack.vehicle_id, ack.command_id);
    vehicle.setDestination(destination.data);
  }

  observe(states: VehicleState[]): void {
    const finished: Receipt[] = [];
    for (const state of states) {
      const id = this.active.get(state.vehicle_id);
      const entry = id && this.receipts.get(id);
      if (!entry || !entry.destination) continue;
      const completed = distanceKm(state, entry.destination) < 0.05;
      if (!completed && state.status !== 'offline' && state.status !== 'charging') continue;
      finished.push({
        ack: { ...entry.ack, status: completed ? 'completed' : 'failed' },
        pending: true,
      });
    }
    if (!finished.length) return;
    this.commit(finished);
    for (const { ack } of finished) {
      this.active.delete(ack.vehicle_id);
      if (ack.status === 'failed') this.fleet.get(ack.vehicle_id)?.clearDestination();
    }
  }

  async flush(publish: (ack: CommandAck) => Promise<void>): Promise<void> {
    for (const [id, entry] of this.receipts) {
      if (!entry.pending) continue;
      await publish(entry.ack);
      if (this.receipts.get(id) === entry) this.commit([{ ...entry, pending: false }]);
    }
  }

  private commit(entries: Receipt[]): void {
    const next = new Map(this.receipts);
    for (const entry of entries) next.set(entry.ack.command_id, entry);
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify([...next.values()]), { encoding: 'utf8', flush: true });
      renameSync(tmp, this.file);
    }
    for (const entry of entries) this.receipts.set(entry.ack.command_id, entry);
  }
}
