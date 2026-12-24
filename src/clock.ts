// The time the completion rule checks against. Tests move it forward instead of waiting out a
// real session.
export const clock = {
  now: (): number => Date.now(),
};
