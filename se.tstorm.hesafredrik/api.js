'use strict';

module.exports = {
  async getHealth({ homey }) {
    return homey.app.getHealth();
  },
};
