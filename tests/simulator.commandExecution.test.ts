import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, type CommandAck } from '@apiscloud/libs';

import { CommandExecution } from '../core/services/simulator/src/command-execution';
import { loadSimulatorConfig } from '../core/services/simulator/src/config';
import { Fleet } from '../core/services/simulator/src/fleet';

const vehicleId = 'v-000001';
const prefix = 'commands/';
const config = loadSimulatorConfig(loadConfig({ NODE_ENV: 'test' }));
const original = {
  command_id: 'original',
  vehicle_id: vehicleId,
  command_type: 'dispatch',
  payload: { destination: { lat: 31.23, lng: 121.47 } },
};
const cancel = {
  command_id: 'cancel',
  vehicle_id: vehicleId,
  command_type: 'cancel',
  payload: { target_command_id: original.command_id },
};

function receive(execution: CommandExecution, command: object) {
  execution.receive(prefix + vehicleId, prefix, Buffer.from(JSON.stringify(command)));
}

it('resumes accepted work after restart, cancels it, then deduplicates both commands', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'apiscloud-command-test-')), 'state.json');
  receive(new CommandExecution(new Fleet(config), path), original);

  const resumedFleet = new Fleet(config);
  const resumedVehicle = resumedFleet.get(vehicleId)!;
  const resume = jest.spyOn(resumedVehicle, 'setDestination');
  const stop = jest.spyOn(resumedVehicle, 'clearDestination');
  const resumed = new CommandExecution(resumedFleet, path);
  expect(resume).toHaveBeenCalledTimes(1);
  receive(resumed, original);
  expect(resume).toHaveBeenCalledTimes(1);
  receive(resumed, cancel);
  expect(stop).toHaveBeenCalledTimes(1);

  const freshFleet = new Fleet(config);
  const execute = jest.spyOn(freshFleet.get(vehicleId)!, 'setDestination');
  const restarted = new CommandExecution(freshFleet, path);
  receive(restarted, original);
  receive(restarted, cancel);
  const acks: CommandAck[] = [];
  await restarted.flush(async (ack) => {
    acks.push(ack);
  });
  expect(execute).not.toHaveBeenCalled();
  expect(acks.map(({ command_id, status }) => [command_id, status])).toEqual([
    ['original', 'cancelled'],
    ['cancel', 'completed'],
  ]);
});

it('persists a cancellation arriving before its original command', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'apiscloud-command-test-')), 'state.json');
  receive(new CommandExecution(new Fleet(config), path), cancel);
  const fleet = new Fleet(config);
  const execute = jest.spyOn(fleet.get(vehicleId)!, 'setDestination');
  const reopened = new CommandExecution(fleet, path);
  receive(reopened, original);
  expect(execute).not.toHaveBeenCalled();
});

it('does not execute a completed dispatch again or change it to cancelled after restart', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'apiscloud-command-test-')), 'state.json');
  const fleet = new Fleet(config);
  const first = new CommandExecution(fleet, path);
  receive(first, original);
  first.observe([{ ...fleet.get(vehicleId)!.getState(), ...original.payload.destination }]);

  const restartedFleet = new Fleet(config);
  const execute = jest.spyOn(restartedFleet.get(vehicleId)!, 'setDestination');
  const restarted = new CommandExecution(restartedFleet, path);
  receive(restarted, original);
  receive(restarted, cancel);
  const acks: CommandAck[] = [];
  await restarted.flush(async (ack) => {
    acks.push(ack);
  });
  expect(execute).not.toHaveBeenCalled();
  expect(acks.map(({ command_id, status }) => [command_id, status])).toEqual([
    ['original', 'completed'],
    ['cancel', 'rejected'],
  ]);
});
