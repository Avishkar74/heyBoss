#!/usr/bin/env node
// One-time: define a quality gate with conditions on new code and attach it to the project.
// Needs SONAR_TOKEN (admin on the organisation), SONAR_ORGANIZATION and SONAR_PROJECT_KEY in the environment.
import { defineNewCodeGate } from "./harness/sonar.mjs";

const { SONAR_TOKEN: token, SONAR_ORGANIZATION: organization, SONAR_PROJECT_KEY: projectKey } = process.env;
if (!token || !organization || !projectKey) {
  console.error("set SONAR_TOKEN, SONAR_ORGANIZATION and SONAR_PROJECT_KEY first");
  process.exit(2);
}
try {
  const r = await defineNewCodeGate({ token, organization, projectKey });
  console.log(`gate "${r.gateName}" attached to ${projectKey} with ${r.conditions.length} new-code conditions`);
} catch (error) {
  console.error(`could not define the gate: ${error.message}`);
  process.exit(1);
}
