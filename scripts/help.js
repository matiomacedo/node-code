'use strict';
module.exports = `usage: node-code <command> [options]

  start           start the live map of this repository and open its page
  stop            stop it
  install-ana     install the plugin that shows Ana's agents on the map,
                  into $ANA_HOME/plugins (by default ~/.ana/plugins)
  uninstall-ana   remove that plugin again
  help            show this

Options of start and stop:
  --cwd <dir>     the repository, instead of the one of the current folder
  --data <dir>    where the running maps are noted, instead of ~/.node-code
  --no-open       start without opening the page`;
