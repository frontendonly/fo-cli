const envVar = require('../env');
const session = require('../session');
const { log, color } = require('../ui');

const redactToken = token => {
    if (!token) return null;
    return token.length <= 16 ? '*'.repeat(token.length) : `${token.slice(0, 8)}...${token.slice(-6)}`;
};

module.exports =  async() => {
    log.title(`Current environment: ${color.cyan(envVar.env)}`);
    log.plain();
    log.title('Session details:');
    const sessionDetails = session.get();
    let info = [];
   if (sessionDetails){
    info =  [
        `User: ${sessionDetails.userInfo.fullname}`,
        `Email: ${sessionDetails.userInfo.email}`,
    ];

    if (envVar.args.token && sessionDetails.tokens) {
        const { tokens } = sessionDetails;
        info.push(
            `Bearer: ${redactToken(tokens.bearer)}`,
            `Refresh: ${redactToken(tokens.refresh_token)}`,
            `Expires: ${tokens.expires_at ? new Date(tokens.expires_at).toISOString() : 'unknown'}`
        );
    }
   }

   log.list(info);
}