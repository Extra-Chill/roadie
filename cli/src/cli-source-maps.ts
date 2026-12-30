// Preloaded before direct child entry points so Node discovers their maps as
// it loads them, including maps for the installed package in node_modules.
import * as module from 'node:module'

if (module.setSourceMapsSupport) module.setSourceMapsSupport(true, { nodeModules: true })
else process.setSourceMapsEnabled(true)
