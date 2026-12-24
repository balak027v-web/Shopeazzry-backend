const test = require("node:test");
const assert = require("node:assert/strict");
const {SignJWT,generateKeyPair} = require("jose");
const firebase = require("./firebase");

test("missing project permits guests only without a bearer credential", async () => {
  const identify = firebase("");
  assert.equal(await identify({headers:{}}),null);
  assert.equal(await identify({headers:{authorization:"Bearer forged"}}),false);
  assert.throws(()=>firebase("wrong/path"));
});

test("Firebase binds customer to project and subject and rejects invalid claims",async () => {
  const project = "store-fixture";
  const now = Math.floor(Date.now()/1000);
  const {privateKey,publicKey} = await generateKeyPair("RS256");
  const identify = firebase(project,publicKey);
  async function verify(extra={},key=privateKey,check=identify) {
    const token = await new SignJWT({sub:"buyer",role:"admin",iat:now,auth_time:now,
      exp:now+600,aud:project,iss:"https://securetoken.google.com/"+project,
      firebase:{sign_in_provider:"password"},...extra})
      .setProtectedHeader({alg:"RS256",kid:"fixture"}).sign(key);
    return check({headers:{authorization:"Bearer "+token}});
  }
  const staff=firebase(project,publicKey,true);
  assert.equal(await verify({},privateKey,staff),false);
  assert.equal(await verify({email_verified:true,auth_time:now-600},privateKey,staff),false);
  assert.equal((await verify({email_verified:true},privateKey,staff)).id,"firebase:store-fixture:buyer");
  for (const provider of ["google.com","password","phone"])
    assert.deepEqual(await verify({firebase:{sign_in_provider:provider}}),
      {role:"customer",id:"firebase:store-fixture:buyer"});
  for (const claims of [{iss:"another"},{aud:"another"},{exp:now-1},{sub:""},
      {auth_time:now+100},{firebase:{sign_in_provider:"anonymous"}}])
    assert.equal(await verify(claims),false);
  assert.equal(await verify({},(await generateKeyPair("RS256")).privateKey),false);
});
