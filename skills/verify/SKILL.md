---
name: verify
description: Check a feature you just built in a real recorded browser, fix what fails, and check again, before telling the user it is done. Records video, screenshots, API calls and console to TestDino for review. Use when the user runs /testdino:verify, asks to verify, try out or demo a UI change, or wants proof that a web feature works.
argument-hint: "[feature, or nothing for the current diff]"
---

# Verify a feature before saying it is done

Feature: $ARGUMENTS (empty means the current diff)

The recorder, sign-in and safety rules are those of the bug bash: read "Rules for the whole run" and step 2 in `../bugbash/SKILL.md` first. The scripts are in `../bugbash/scripts/`.

1. From the request and the diff, list 2 to 5 scenarios: the main path, one wrong input, and one existing flow the change could break. For each, write down what must be true at the end. Take it from the request, not from your code.
2. Call `create_session` named after the feature, with the scenarios as its `mission` and `tags: ["verify"]`. Give the user the link, then go on without waiting.
3. Record each scenario with `record.mjs`. Put an `expect()` on the result in its last step, so the pass is checked and not only looked at.
4. A scenario passes only when the expected result is there **and** no signal is left unexplained. An API error behind a good-looking screen is a failure.
5. On a failure, `finish` it as `failed`, fix the app code, and use `record.mjs rerun <recording> --session <SES-id>`. Never loosen the expected result. Stop after 3 attempts on the same problem and tell the user what you know.
6. When all pass, run `record.mjs log --session <SES-id>`.

Report: the session link, each scenario with its final result, what failed on the way and how it was fixed, and what was not checked. Tell the user they can click any screenshot in TestDino to leave a comment, then run `/testdino:review <SES-id>`.
