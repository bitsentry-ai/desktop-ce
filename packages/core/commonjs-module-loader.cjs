'use strict'

function loadFresh(modulePath) {
  const resolvedPath = require.resolve(modulePath)
  Reflect.deleteProperty(require.cache, resolvedPath)
  return require(resolvedPath)
}

module.exports = { loadFresh }
