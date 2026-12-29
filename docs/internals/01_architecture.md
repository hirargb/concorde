# Architecture

## Where the time goes

1. **One compile.** esbuild builds the app and all test files into one script. Each test file runs that script again, which gives it new
   modules without a second compile.
2. **No HTTP between a test and its database.** D1 is `node:sqlite` in memory, and R2 is a map.
3. **Savepoints.** The isolated storage of a suite or a test is a SQLite savepoint.
4. **One replay of the migrations.** The first file that applies them records the statements. A file that sends the same statements
   gets the finished database. At the first different statement, it continues from the exact state before it.
5. **Virtual timers.** When nothing else can run, the clock jumps to the next timer.
6. **Processes instead of threads.** SQLite threads in one process wait for one lock.
7. **Small crypto calls run in place.** HMAC and digests of up to 64 KB skip the thread pool, because the virtual clock cannot see work
   that waits there.

Points 2, 3, 4, 5 and 7 are for Workers. A plain vitest project gets the compile and the warm processes, so it gains less.

## Why the results can be trusted

`expect`, the spies, the snapshots and the environments are vitest's own code, loaded from the tested project. Concorde replaces the
part around them: finding the tests, running them and giving them a platform.

A failure is checked in vitest. A false pass cannot be checked that way, so these rules prevent it:

- An unknown option, plugin or binding stops the run.
- A test that needs the real runtime is reported as deferred.
- Faults are put into copies of real projects, and both runners must fail the same tests.

## Decisions that look odd

- **The bundle keeps unused code for coverage.** esbuild would remove a function that nobody calls, and the report would then not show it
  as uncovered.
- **Selection follows functions, not files.** In a Worker, almost every test imports the app, so a file graph would select everything.
- **The commands never call `process.exit` at the end.** That drops output that is still in a pipe.
- **The Workers bindings do not know vitest or the project.** That keeps the packages free of cycles, and `scripts/check-conventions.ts`
  enforces it.
