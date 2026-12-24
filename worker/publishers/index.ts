import { PublishError } from "../../src/lib/platforms/errors";
import type { Publisher } from "../types";

/** Stands in for a platform this build cannot publish to. It fails the post and says why. */
export function unavailablePublisher(name: string): Publisher {
  const reason = `${name} publishing is not part of this worker build`;
  return {
    publish: async () => {
      throw new PublishError("validation", reason, { code: "not_built" });
    },
    reconcile: async () => ({ state: "unknown", reason }),
  };
}

export function createPublishers(): Record<"x" | "instagram", Publisher> {
  return { x: unavailablePublisher("X"), instagram: unavailablePublisher("Instagram") };
}
