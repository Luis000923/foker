# Record what old code does

A characterization test describes what the code does today, right or wrong. It is a safety net, not a specification.

## Choose what to record
Record the behaviour that the change can reach: the page of the request, the pages that share a file with it, and
every write to a database, file or email. Leave the rest out and say so.

## Choose how
1. The project has tests: add cases with its own tool.
2. It has functions without output: call them from a small script with fixed inputs, and store the results.
3. It is only pages: start it on this computer with synthetic data. For PHP, `php -S 127.0.0.1:8080 -t <folder>`.
   Store the status, the visible text and the redirect of each request, valid and invalid.
4. It cannot start: say why. Without a way to run it, report the change as not tested.

## Make it repeatable
- Fix dates, random values and ids, or leave them out of the comparison with a written reason.
- Load the same synthetic rows before each run. Never use a copy of the real database.
- Replace email, payments and other services with a local double that stores what it receives.
- An outdated version that this computer does not have runs in a container, without access to other networks.

## When the record shows a defect
Keep the test with the current result and report the defect. Correct it only when the request includes it, and then
change that expected result in the same commit.
