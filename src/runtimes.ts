import { openT3, t3Presentation, t3Milestones } from './t3/index.ts';
import type { Config } from './config.ts';
import type { Runtime } from './runtime.ts';

export function openRuntime(config: Pick<Config, 'runtime'>, options?: { persistent?: boolean }): Runtime {
  switch (config.runtime.kind) { case 't3': return openT3(config.runtime, options); }
}
export function runtimePresentation(config: Pick<Config, 'runtime'>) {
  switch (config.runtime.kind) { case 't3': return t3Presentation; }
}
export const runtimeMilestones = t3Milestones;
