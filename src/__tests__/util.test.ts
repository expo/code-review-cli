import { describe, expect, test } from "bun:test";

import { mapWithLimit, sleep } from "../core/util.js";

/** The highest number of calls that ran at the same time. */
async function mostAtOnce(items: number, limit: number): Promise<number> {
  let running = 0;
  let most = 0;
  await mapWithLimit(Array.from({ length: items }), limit, async () => {
    running++;
    most = Math.max(most, running);
    await sleep(5);
    running--;
  });
  return most;
}

describe("Running calls with a limit", () => {
  test("should run every item with its index", async () => {
    const seen: string[] = [];
    await mapWithLimit(["a", "b", "c"], 2, async (item, index) => {
      seen[index] = item;
    });
    expect(seen).toEqual(["a", "b", "c"]);
  });

  test("should run at most the limit of calls at the same time", async () => {
    expect(await mostAtOnce(8, 3)).toBe(3);
  });

  test("should run nothing for an empty list", async () => {
    expect(await mostAtOnce(0, 3)).toBe(0);
  });

  test("should run one call at a time when the limit is below one", async () => {
    expect(await mostAtOnce(4, 0)).toBe(1);
  });
});
