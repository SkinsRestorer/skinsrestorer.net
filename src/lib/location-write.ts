import { Effect } from "effect";
import type { LatestTask } from "./latest-effect";

/**
 * Write typed text to the URL after a pause. The input and the filter use the
 * text at once; only the history entry waits. A write that is still waiting
 * when the location changes (Back, Forward, or a link) is dropped, so it
 * cannot overwrite the newer entry. The pause runs on `task`, so a new
 * value, `cancel`, or the end of the task's owner stops it.
 */
export class LocationWrite<T> {
  /** An identity of the current history entry. */
  private readonly location: () => string;
  private readonly write: (value: T) => void;
  private readonly wait: number;
  private readonly task: LatestTask<never>;
  private waiting: { value: T; location: string } | undefined;

  constructor(
    location: () => string,
    write: (value: T) => void,
    wait: number,
    task: LatestTask<never>,
  ) {
    this.location = location;
    this.write = write;
    this.wait = wait;
    this.task = task;
  }

  schedule(value: T) {
    this.waiting = { value, location: this.location() };
    this.task.run(
      Effect.sleep(this.wait).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.commit();
          }),
        ),
      ),
    );
  }

  /** Write the waiting value now, if its entry is still current. */
  flush() {
    this.task.cancel();
    this.commit();
  }

  cancel() {
    this.task.cancel();
    this.waiting = undefined;
  }

  private commit() {
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting && waiting.location === this.location())
      this.write(waiting.value);
  }
}
