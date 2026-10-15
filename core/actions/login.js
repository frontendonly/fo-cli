const authenticator = require("../apis/authenticator")
const { log } = require('../ui');

module.exports = async(force) => {
    await authenticator.connect(!!force)
        .catch(log.fail);
}