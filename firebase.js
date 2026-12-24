const {createRemoteJWKSet,jwtVerify,errors} = require("jose");
const keys = createRemoteJWKSet(new URL(
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
));

module.exports = function firebase(project, verifier = keys, staff = false) {
  if (!project) return req => req.headers.authorization === undefined ? null : false;
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw Error("Invalid FIREBASE_PROJECT_ID");
  return async req => {
    const header = req.headers.authorization;
    if (header === undefined) return null;
    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(header)?.[1];
    if (!token) return false;
    try {
      const {payload:p} = await jwtVerify(token,verifier,{
        issuer:"https://securetoken.google.com/"+project,audience:project,
        algorithms:["RS256"],requiredClaims:["exp","iat","auth_time","sub"]
      });
      const now = Date.now()/1000;
      if (p.aud !== project || typeof p.sub !== "string" || !p.sub || p.sub.length>128 ||
          !Number.isInteger(p.auth_time) || p.auth_time>now || p.iat>now ||
          p.firebase?.tenant || !["password","google.com","phone"].includes(p.firebase?.sign_in_provider))
        return false;
      if (staff && (p.email_verified!==true || p.auth_time < now-300 || p.firebase.sign_in_provider!=="password")) return false;
      return {id:"firebase:"+project+":"+p.sub,role:"customer"};
    } catch (err) {
      if (err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout)) return false;
      throw err;
    }
  };
};
