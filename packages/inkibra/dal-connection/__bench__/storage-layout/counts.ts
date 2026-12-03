/** How many rows of each type a synthetic construct of `size` rows holds. */
export type SeedCounts = {
  people: number;
  endpoints: number;
  lanes: number;
  grants: number;
  conversations: number;
  fillers: number;
  logs: number;
};

export function seedCounts(size: number): SeedCounts {
  const people = Math.max(20, Math.round(size * 0.004));
  const endpoints = people * 2;
  const lanes = people;
  const grants = people * 3;
  const conversations = Math.max(10, Math.round(people / 2));
  const fillers = Math.round(size * 0.05);
  const logs = Math.max(
    0,
    size - people - endpoints - lanes - grants - conversations - fillers,
  );
  return { people, endpoints, lanes, grants, conversations, fillers, logs };
}
