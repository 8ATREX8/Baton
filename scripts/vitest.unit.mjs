import config from '../vitest.config.cjs'

export default {
  test: { ...config.test, globalSetup: ['./scripts/unit-temp-run.mjs'], setupFiles: ['./scripts/unit-temp-worker.mjs'] }
}
