# Testing

## Do you need a new test?

Every fix needs proof. Put it in the pull request.

A permanent test is for a bug that could come back quietly and give a wrong result,
lose data, leave a process running or open a security hole. For anything else, the
proof is enough. If a test nearby almost covers it, extend that one.

## Compare with vitest

Whenever you can, run the same test project in both and compare. An assertion we
write ourselves only proves that we agree with ourselves.

`packages/testkit` makes small projects for this. Unit tests sit next to their
module.

## Change a Workers binding

Ask the real runtime first. `packages/testkit/workerd` has the questions and
workerd's answers. Record the new answer there, watch the test fail, then change the
simulation.

## Don't sleep

Wait for the promise, the message or the exit that says it's done. Poll only for
another process or the file system, and always give up at some point.

## Skip only for missing packages

Say which one is missing. A skipped test that nobody understands is worse than none.
