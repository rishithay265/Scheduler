import type { Publisher } from "../types";
import { createInstagramPublisher } from "./instagram";
import { createXPublisher } from "./x";

export function createPublishers(): Record<"x" | "instagram", Publisher> {
  return { x: createXPublisher(), instagram: createInstagramPublisher() };
}
