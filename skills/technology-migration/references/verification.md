# Prove that both applications behave the same

Both run on this computer with the same synthetic data, each with its own copy of the database. Foker only sends
requests to this computer.

1. Edit `foker/migrations/<id>/scenarios.yaml`. Use invented people. Cover for each component: the normal case,
   invalid input, an empty result, something that does not exist, and access without permission.
2. `npx foker migrate --baseline --source-url http://127.0.0.1:<port>`. Load the synthetic data again.
3. `npx foker migrate --verify --target-url http://127.0.0.1:<port>`.

Steps of a scenario share cookies and send the hidden fields of the last form, so a CSRF token needs no work.

- A visitor who sends data without having seen a form: `without_form: true`. The permission answers, not the missing token.
- A changed address goes in `paths`, and its scenario uses `redirects: true` once: the old address must redirect.
- `seo` compares title, description, canonical address, robots and structured data.
- A date or a number that always changes goes in `ignore`, with a reason that appears in the report.
- An intended difference goes in `differences` with a reason. The result is then `REQUIRES_HUMAN_REVIEW`.
- What happens after a click needs a browser script that you write once and run against both. Store its two JSON
  results and name them in `snapshot`. The report says that this evidence comes from files.

## Several requests at once

An application that writes data needs one scenario with `concurrent`, sent to both applications in the same way:

```yaml
- id: at-once
  covers: [C03]
  concurrent:
    times: 10 # visitors at the same moment, 50 at most
    rounds: 10 # repetitions, 20 at most
    send: { path: /orders, form: { name: "Ana {id}" } } # {id}: a text of its own; {n}, {round}: numbers
    read: { path: /orders } # shows the data afterwards
    each: "Ana {id}" # each accepted request is there, once
```

- A limited resource: `statuses: { 201: 1, 409: 9 }`, `shows: ['"left":0']` and `rounds: 1`.
- Each visitor makes the `steps` of the scenario first: put there the login, or the page of the form that has a CSRF token.
- Load the synthetic data again before each comparison, and start both applications with several workers.
- `EQUIVALENT` and `IMPROVED_BEHAVIOR` pass. `INTRODUCED_REGRESSION` fails. `EXISTING_DEFECT` means that both do it: the
  data is still wrong, so correct it in the new application or let a person decide.
- `INCONCLUSIVE` proves nothing; its reason is in the answer. If two visitors share no data, write why in
  `no_concurrency: "..."`: the result is `NOT_APPLICABLE`.
- Races are luck: a burst without faults does not prove that there are none.

## What is left

Requests do not show everything. Compare the rows of both databases, the stored files and the local outbox, and say
what nobody compared: heavy load, real browsers, screen readers, other systems.

To see that a fault is found, break something in a copy of the new code, run
`npx foker migrate --verify --rehearsal --target-url <that copy>` and look for `detected: true`. A rehearsal saves
nothing: it adds no correction and does not change the state. Never do it with a normal `--verify`.
