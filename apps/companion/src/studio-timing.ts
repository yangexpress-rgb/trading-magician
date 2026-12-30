import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readStudioTiming, STUDIO_TIMING_DEFAULTS, type StudioTiming } from '@tm/domain';

/**
 * The owner's job times (N949, ADR 0239), as the app hands them on with each hello. The last ones
 * are kept in `studio-timing.json` in the companion's folder, so a restart without the app keeps
 * them, and the market store (which reads the companion's folder, never writes it) starts its
 * night at the same time. Without a file, the defaults: the times as they were before N949.
 */

export const studioTimingFile = (home: string) => join(home, 'studio-timing.json');

/** The times kept in the companion's folder, or the defaults. */
export async function readStudioTimingFile(home: string): Promise<StudioTiming> {
  try {
    return readStudioTiming(JSON.parse(await readFile(studioTimingFile(home), 'utf8')));
  } catch {
    return STUDIO_TIMING_DEFAULTS;
  }
}

export class StudioTimingHolder {
  private value: StudioTiming;

  constructor(
    private readonly home: string | null,
    initial: StudioTiming = STUDIO_TIMING_DEFAULTS,
  ) {
    this.value = initial;
  }

  static async load(home: string): Promise<StudioTimingHolder> {
    return new StudioTimingHolder(home, await readStudioTimingFile(home));
  }

  current(): StudioTiming {
    return this.value;
  }

  /**
   * Takes the times a hello brought (absent from an older app: kept as they are). Returns the
   * changed fields' names, after writing the file, or an empty list.
   */
  async take(sent: unknown): Promise<string[]> {
    if (sent === undefined || sent === null) return [];
    const next = readStudioTiming(sent);
    const changed = (Object.keys(next) as (keyof StudioTiming)[]).filter(
      (k) => next[k] !== this.value[k],
    );
    if (!changed.length) return [];
    if (this.home) {
      const part = `${studioTimingFile(this.home)}.part`;
      await writeFile(part, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(part, studioTimingFile(this.home));
    }
    this.value = next;
    return changed;
  }
}
