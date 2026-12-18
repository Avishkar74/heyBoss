Fix for prompt 65 (voice/main.py, voice/tests/test_main.py). Do not run anything; `python -m py_compile` is fine. No NOSONAR. You write all code.

Problem, observed by running `voice/.venv/Scripts/python.exe -m unittest discover -s voice/tests -t . -v`: it hangs forever (killed at 300 s) in `test_main.SidecarTest.test_listener_is_only_armed_when_playback_is_quiet`; every test before it passes (23). No test may ever block on hardware, a real clock longer than a second, or stdin.

1. Find why that test blocks (likely the sidecar loop re-arming the fake trigger forever, because `close_input()` is only called when `len(detector.armed_quiet) == 2` and the fake never gets there, or a wait with no timeout). Fix the root cause: either the test (make it deterministic: the fake trigger yields its event once, the sidecar is closed from a `done`/`ready` reaction, and assert on `armed_quiet`), or main.py if the loop has an unbounded wait that a real run could also hit (every blocking wait in main.py must have a timeout or be interruptible by close_input). Say which it was.
2. Add a guard so a future hang fails instead of freezing: `run_sidecar` in the test helper runs the sidecar in a daemon thread and joins with a 5 s timeout, then calls `app.close_input()` and fails the test with a clear message if the thread is still alive. Apply it to every sidecar test.
3. Keep all other tests and behaviour unchanged. Do not weaken any assertion.

Report what the cause was and what you assumed.
