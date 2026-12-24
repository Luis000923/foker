// Polls in memory. A vote counts once for each voter; voting again moves the vote while the poll is open.
const polls = new Map([
  [1, { id: 1, question: '¿Día de reunión?', options: ['lunes', 'jueves'], closed: false, votes: new Map([['ana', 0]]) }],
  [2, { id: 2, question: 'Color', options: ['azul', 'rojo', 'verde'], closed: true, votes: new Map([['ana', 2], ['leo', 2], ['mar', 0]]) }],
]);
let next = 3;

function results(poll) {
  const count = poll.options.map(() => 0);
  for (const option of poll.votes.values()) count[option]++;
  const total = poll.votes.size;
  // The percentages are whole and always add up to 100: the rest goes to the largest fractions, first option first.
  const exact = count.map((c) => (total ? (c * 100) / total : 0));
  const share = exact.map(Math.floor);
  const order = exact.map((e, i) => [e - share[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  let rest = total ? 100 - share.reduce((a, b) => a + b, 0) : 0;
  for (const [, i] of order) if (rest-- > 0) share[i]++;
  return poll.options.map((option, i) => ({ option, votes: count[i], percent: share[i] }));
}

module.exports = {
  all: (open) => [...polls.values()].filter((p) => open === undefined || p.closed !== open),
  get: (id) => polls.get(id),
  add(question, options) {
    const poll = { id: next++, question, options, closed: false, votes: new Map() };
    polls.set(poll.id, poll);
    return poll;
  },
  results,
};
