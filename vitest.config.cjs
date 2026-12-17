const { defaultExclude } = require('vitest/config')

module.exports = {
  test: { exclude: [...defaultExclude, '**/.baton-worktrees/**', '**/.tmp-test/**'] }
}
