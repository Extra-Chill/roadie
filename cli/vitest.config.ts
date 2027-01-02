// Vitest configuration for the roadie discord package.
// Injects ROADIE_VITEST=1 so config.ts and db.ts auto-isolate from the real
// ~/.roadie/ database and the running bot's Hrana server.
//
// CPU profiling: set VITEST_CPU_PROF=1 to generate .cpuprofile files in
// ./tmp/cpu-profiles/. Analyze with: node ../profano/dist/cli.js tmp/cpu-profiles/CPU.*.cpuprofile
// Run only one test file at a time to avoid overloading the machine:
//   VITEST_CPU_PROF=1 pnpm test --run src/some-file.test.ts

import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

const cpuProf = process.env.VITEST_CPU_PROF === '1'

export default defineConfig({
  test: {
    globalSetup: ['./vitest.global-setup.ts'],
    testTimeout: 8_000,
    hookTimeout: 5_000,
    env: {
      ROADIE_VITEST: '1',
      // A developer's remote pool must not leak into tests: an empty value
      // means "no remote pool" (credentials/pool-accounts.ts).
      ROADIE_POOL_URL: '',
    },
    // Use isolated forks up to the process's CPU allowance. Global setup
    // limits runs that select e2e fixtures to one worker, as those fixtures
    // contend for shared resources. Profiling and watch mode are also serial.
    pool: 'forks',
    maxWorkers: cpuProf ? 1 : availableParallelism(),
    poolOptions: {
      forks: {
        execArgv: cpuProf
          ? ['--cpu-prof', '--cpu-prof-dir=tmp/cpu-profiles']
          : [],
      },
    },
  },
})
