// Run from Service after verify, with a pairing-only UI build and fresh migrated PG.
require('reflect-metadata');
const assert = require('node:assert/strict');
const {randomUUID,randomBytes,createHash} = require('node:crypto');
const {mkdtemp,writeFile,rm} = require('node:fs/promises');
const {resolve} = require('node:path');
const {Module} = require('@nestjs/common');
const {NestFactory} = require('@nestjs/core');
const {ConfigService} = require('@nestjs/config');
const {JwtService} = require('@nestjs/jwt');
const {PrismaClient} = require('@prisma/client');
const {JwtStrategy} = require('../../dist/src/modules/auth/strategies/jwt.strategy');
const {AuthService} = require('../../dist/src/modules/auth/auth.service');
const {WorkroomOwnerPairingController} = require('../../dist/src/modules/mcp/workroom-owner-pairing.controller');
const {WorkroomOwnerPairingRuntime} = require('../../dist/src/modules/mcp/workroom-owner-pairing.runtime');
const {createWorkroomOwnerPairingHost} = require('../../dist/src/modules/mcp/workroom-owner-pairing-host');
const {pairingOwnerPin} = require('../../dist/src/modules/mcp/workroom-owner-pairing-serving-config');
const ui=resolve(process.argv[2]);
const {chromium}=require(require.resolve('playwright',{paths:[ui]}));
const realFetch=global.fetch;
async function run(){
  const url=new URL(process.env.PAIRING_SETTINGS_TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/pairing_settings_fixture');
  assert.notEqual(url.port,'32771');
  const db=new PrismaClient({datasourceUrl:url.href});
  const directory=await mkdtemp('/tmp/wr-connected-');
  const file=directory+'/serving.json';
  const owner=randomUUID(), other=randomUUID(), salt=randomBytes(32).toString('base64url');
  const scope={issuer:randomUUID(),guildId:'111111111111111111',parentId:'222222222222222222',
    conversationId:'333333333333333333',senderId:'444444444444444444',applicationId:'555555555555555555',accountId:'fixture'};
  const expectedDiscordOwnerId='666666666666666666';
  const secret=randomBytes(32).toString('hex');
  const config=new ConfigService({PORT:'3001',WORKROOM_PAIRING_PROCESS_ROLE:'serving',WORKROOM_PAIRING_SERVING_FILE:file,JWT_SECRET:secret});
  const runtime=new WorkroomOwnerPairingRuntime(db,config);
  const token=sub=>new JwtService().sign({sub,jti:randomUUID()},{secret,expiresIn:300});
  const original=token(owner), changed=token(owner);
  const origin='https://goals.keycasey.com', callback='/settings/workroom/discord/callback';
  const base='/api/team-access/projects/pilot/pairing/';
  let app,browser,challenge,exchanges=0,identity='normal';
  try{
    await writeFile(file,JSON.stringify({enabled:true,directory,scope,expectedDiscordOwnerId,socketPath:directory+'/return.sock',
      operatorPath:directory+'/op.sock',expectedOwner:{salt,pin:pairingOwnerPin(scope,salt,owner)}}),{mode:0o600});
    await db.user.createMany({data:[owner,other].map(id=>({id,name:'Fixture',email:id+'@example.invalid'}))});
    global.fetch=async (url,opts)=>{
      assert.equal(opts.redirect,'error');
      if(url==='https://discord.com/api/oauth2/token'){
        exchanges++;
        assert.equal(opts.body.get('client_id'),scope.applicationId);
        assert.equal(opts.body.get('redirect_uri'),origin+callback);
        assert.equal(opts.body.get('code'),'fixture');
        assert.equal(createHash('sha256').update(opts.body.get('code_verifier')).digest('base64url'),challenge);
        return Response.json({access_token:'fixture',scope:'identify',token_type:'Bearer'});
      }
      assert.equal(url,'https://discord.com/api/v10/oauth2/@me');
      assert.equal(opts.headers.Authorization,'Bearer fixture');
      return Response.json({scopes:['identify'],application:{id:identity==='wrong-app'?'wrong':scope.applicationId},
        user:{id:identity==='wrong-user'?'wrong':identity==='request-sender'?scope.senderId:expectedDiscordOwnerId}});
    };
    class Fixture {}
    Module({controllers:[WorkroomOwnerPairingController],providers:[JwtStrategy,{provide:ConfigService,useValue:config},
      {provide:AuthService,useValue:Object.assign(Object.create(AuthService.prototype),{prisma:db})},
      {provide:WorkroomOwnerPairingRuntime,useValue:runtime}]})(Fixture);
    app=await NestFactory.create(Fixture,{logger:false,abortOnError:false});
    app.setGlobalPrefix('api');
    await app.listen(0,'127.0.0.1');
    const local=await app.getUrl();
    const post=(path,body,bearer=original)=>realFetch(local+base+path,{method:'POST',redirect:'error',
      headers:{'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},body:JSON.stringify(body)});
    const host=createWorkroomOwnerPairingHost({db,readPolicy:()=>scope,isExpectedOwner:p=>p.ownerRef===owner,
      verifyDiscordReceipt:async()=>false,stageVerifiedOwner:async()=>{throw Error('unexpected stage')}});
    const intent=await host.openRequestedWindow(scope,()=>{});
    assert(intent);
    const {transactionId}=intent;
    const begin={action:'begin_owner_pairing'};
    assert.equal((await post('begin',begin,null)).status,401);
    assert.equal((await post('begin',begin,token(other))).status,404);
    const view=await (await post('begin',begin)).json();
    assert.equal(view.transactionId,transactionId);
    assert.equal(Date.parse(view.expiresAt),intent.expiresAt);
    const staged=async()=> (await db.$queryRaw`SELECT count(*)::int AS n FROM "WorkroomPrivateOwnerComparison" WHERE issuer=${scope.issuer}`)[0].n;
    browser=await chromium.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND'],executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium'});
    for(const mode of ['signed-out','different-session','wrong-app','wrong-user','request-sender']){
      identity=mode;
      const tabKey=randomBytes(32).toString('base64url');
      assert.equal((await post('settings',{action:'start',transactionId})).status,404);
      const start=await post('settings',{action:'start',tabKey,transactionId});
      assert.equal(start.status,201);
      const params=new URL((await start.json()).url).searchParams;
      challenge=params.get('code_challenge');
      const state=params.get('state');
      const before=exchanges, statuses=[];
      assert.equal((await post('settings',{action:'exchange',code:'fixture',state,tabKey:randomBytes(32).toString('base64url')})).status,404);
      assert.equal(exchanges,before);
      const page=await browser.newPage({serviceWorkers:'block',viewport:{width:375,height:812}});
      page.setDefaultTimeout(6000);
      await page.addInitScript(key=>sessionStorage.setItem('workroom.oauth.tab',key),tabKey);
      await page.addInitScript(t=>{if(t)localStorage.setItem('auth_token',t)},mode==='signed-out'?null:mode==='different-session'?changed:original);
      await page.route('**/*',async route=>{
        const req=route.request(), u=new URL(req.url());
        if(u.origin!==origin)return route.abort();
        if(u.pathname===callback)return route.fulfill({path:resolve(ui,'dist/index.html')});
        if(u.pathname.startsWith('/assets/'))return route.fulfill({path:resolve(ui,'dist',u.pathname.slice(1))});
        if(u.pathname!==base+'settings')return route.abort();
        const res=await route.fetch({url:local+u.pathname,maxRedirects:0});
        statuses.push(res.status());
        await route.fulfill({response:res});
      });
      await page.goto(origin+callback+'?code=fixture&state='+state);
      await page.getByText(/Could not verify/).waitFor();
      assert.deepEqual(statuses,mode==='signed-out'?[]:[404]);
      assert.equal(await staged(),0);
      assert.equal(page.url(),origin+callback);
      assert.equal(exchanges-before,['signed-out','different-session'].includes(mode)?0:1);
      console.log(mode,'passed');
      await page.close();
    }
    // Exercise the actual Settings panel. Only non-pairing UI dependencies and Discord are simulated.
    identity='normal';
    const panel=await browser.newPage({serviceWorkers:'block',viewport:{width:375,height:812}});
    panel.setDefaultTimeout(10000);
    const actions=[];
    let browserKey, browserState;
    await panel.addInitScript(({origin,original})=>{
      if(location.origin===origin && location.pathname==='/settings')localStorage.setItem('auth_token',original);
    },{origin,original});
    await panel.route('**/*',async route=>{
      const req=route.request(), u=new URL(req.url());
      if(u.origin==='https://discord.com' && u.pathname==='/oauth2/authorize'){
        const params=u.searchParams;
        assert.equal(req.headers().authorization,undefined);
        assert.equal(params.get('scope'),'identify');
        assert.equal(params.get('client_id'),scope.applicationId);
        assert.equal(params.get('redirect_uri'),origin+callback);
        assert.equal(params.get('code_challenge_method'),'S256');
        assert(browserKey && !u.href.includes(browserKey));
        browserState=params.get('state');
        challenge=params.get('code_challenge');
        // Playwright only intercepts the first request of an HTTP redirect chain.
        // Use a separate document navigation to keep the callback inside the fixture.
        assert.match(browserState,/^[A-Za-z0-9_-]{43}$/);
        const target=origin+callback+'?code=fixture&state='+browserState;
        return route.fulfill({contentType:'text/html',body:'<script>location.replace('+JSON.stringify(target)+')</script>'});
      }
      if(u.origin!==origin)return route.abort();
      if(['/settings',callback].includes(u.pathname))return route.fulfill({path:resolve(ui,'dist/index.html')});
      if(u.pathname.startsWith('/assets/'))return route.fulfill({path:resolve(ui,'dist',u.pathname.slice(1))});
      if(u.pathname==='/api/auth/me')return route.fulfill({json:{id:owner,name:'Fixture',email:'fixture@example.invalid',settings:{}}});
      if(u.pathname==='/api/oauth/connections')return route.fulfill({json:[]});
      if(![base+'settings',base+'begin'].includes(u.pathname))return route.fulfill({status:404,json:{}});
      const body=req.postDataJSON();
      actions.push(body.action);
      if(body.action==='start')browserKey=body.tabKey;
      const res=await route.fetch({url:local+u.pathname,maxRedirects:0});
      assert.equal(res.status(),201);
      if(body.action==='begin_owner_pairing'){
        const reopened=await res.json();
        assert.equal(reopened.transactionId,transactionId);
        assert.equal(Date.parse(reopened.expiresAt),intent.expiresAt);
      }
      return route.fulfill({response:res});
    });
    await panel.goto(origin+'/settings?tab=connected-apps');
    await panel.getByRole('button',{name:'Begin owner pairing'}).click();
    await panel.getByRole('button',{name:'No DM? Verify with Discord'}).click();
    const confirm=panel.getByRole('button',{name:'Confirm pairing'});
    await confirm.waitFor();
    assert.equal(panel.url(),origin+callback);
    assert.equal(await panel.evaluate(()=>sessionStorage.getItem('workroom.oauth.tab')),null);
    assert.equal(await staged(),0);
    assert.equal((await post('settings',{action:'exchange',code:'fixture',state:browserState,tabKey:browserKey})).status,404);
    await confirm.click();
    await panel.getByText(/Owner paired/).waitFor();
    assert.deepEqual(actions,['begin_owner_pairing','start','exchange','confirm']);
    assert.equal(await staged(),1);
    console.log('Settings buttons, simulated Discord redirect, explicit confirmation passed');
    const [row]=await db.$queryRaw`SELECT "endedAt","expiresAt","discordReceipt","launchMessageId" FROM "WorkroomPrivateOwnerPairing" WHERE id=${transactionId}::uuid`;
    assert(row.endedAt && row.expiresAt.getTime()===intent.expiresAt && !row.discordReceipt && !row.launchMessageId);
    assert.equal(await db.goalMcpTeam.count({where:{ownerId:owner}}),0);
    console.log('PASS original deadline, one staged owner, no DM receipt or team');
  } finally {
    global.fetch=realFetch;
    await browser?.close();
    await app?.close();
    await db.$disconnect();
    await rm(directory,{recursive:true,force:true});
  }
}
run().catch(e=>{console.error(e.name,e.code,e.stack?.split('\n').filter(l=>l.includes('workroom-settings-connected')).slice(0,2));process.exitCode=1;});
