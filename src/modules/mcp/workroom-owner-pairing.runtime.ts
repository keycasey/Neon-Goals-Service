import { armRequestAdmission } from './workroom-request-admission';
import { createSettingsOAuth } from './workroom-settings-oauth';
import type { BrowserProof } from './workroom-owner-pairing-host';
import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Socket } from 'node:net';
import { isAbsolute, normalize } from 'node:path';
import { PrismaService } from '../../config/prisma.service';
import { createWorkroomOwnerPairingHost } from './workroom-owner-pairing-host';
import { createWorkroomOwnerPairingCustody } from './workroom-owner-pairing-custody';
import { matchesPairingOwner, readWorkroomPairingServingFile, type PairingServingConfig } from './workroom-owner-pairing-serving-config';
import { startWorkroomPairingOperator } from './workroom-owner-pairing-operator';
import { startWorkroomOwnerPairingReturnPath } from './workroom-owner-pairing-wire';
import { serveWorkroomPairingRequestStream } from './workroom-pairing-request-stream';

type Core = ReturnType<typeof createWorkroomOwnerPairingHost>;
type Custody = ReturnType<typeof createWorkroomOwnerPairingCustody>;
type Listener = Awaited<ReturnType<typeof startWorkroomOwnerPairingReturnPath>>;
const value = (config: ConfigService, key: string) => config.get<string>(key);

@Injectable()
export class WorkroomOwnerPairingRuntime implements OnModuleInit, OnModuleDestroy {
  #settings?: ReturnType<typeof createSettingsOAuth>;
  #core?: Core;
  #custody?: Custody;
  #listener?: Listener;
  #operator?: Awaited<ReturnType<typeof startWorkroomPairingOperator>>;
  #serving?:PairingServingConfig;
  #withdraw?: ReturnType<typeof armRequestAdmission>;
  #requestStream?: Socket;

  constructor(private readonly db: PrismaService, private readonly config: ConfigService) {}

  private scope() {
    const c = this.config;
    if (!this.#serving || value(c,'WORKROOM_PAIRING_PROCESS_ROLE') !== 'serving' || value(c,'PORT') !== '3001'
      || value(c,'WORKROOM_OWNER_PAIRING_ENABLED') === 'false'
      || value(c,'WORKROOM_PILOT_OWNER_ID') !== undefined
      || ['WORKROOM_GRANT_ADMIN_ENABLED','WORKROOM_PROJECTS_ENABLED','WORKROOM_AGENT_READS_ENABLED',
        'WORKROOM_AGENT_WRITES_ENABLED','WORKROOM_AGENT_CREATION_ENABLED','WORKROOM_CLAIM_GRANT_ENABLED','WORKROOM_OWNER_PILOT_SETUP_ENABLED']
        .some(key => value(c,key) === 'true')) return undefined;
    const scoped=this.#serving.scope;
    const {guildId,conversationId,parentId}=scoped;
    return new Set([guildId,conversationId,parentId]).size===3?scoped:undefined;
  }

  isPairingActive(){return !!this.#core&&!!this.scope();}

  async onModuleInit() {
    if (value(this.config,'WORKROOM_PAIRING_PROCESS_ROLE')!=='serving'
      || value(this.config,'PORT')!=='3001'
      || value(this.config,'WORKROOM_OWNER_PAIRING_ENABLED')==='false') return;
    const file=value(this.config,'WORKROOM_PAIRING_SERVING_FILE');
    if(!file)return;
    let digest:string;
    this.#serving=await readWorkroomPairingServingFile(file, hash=>{digest=hash;});
    // Do not let the first authenticated account reserve a pairing request.
    if(!this.#serving?.expectedOwner)return;
    const serving=this.#serving;
    const scope=this.scope();
    const {socketPath,directory,operatorPath}=this.#serving;
    const lookupSocket = value(this.config,'WORKROOM_OMB_LOOKUP_SOCKET');
    if (!scope || !socketPath || !directory || !isAbsolute(socketPath) || !isAbsolute(directory)
      || normalize(socketPath) !== socketPath || normalize(directory) !== directory
      || (lookupSocket && normalize(lookupSocket) === socketPath)
      || (operatorPath && (!isAbsolute(operatorPath) || normalize(operatorPath) !== operatorPath
        || operatorPath === socketPath || (lookupSocket && normalize(lookupSocket) === operatorPath)))) {
      throw new Error('Invalid protected Workroom pairing configuration');
    }
    const stillExact = () => {
      const live = this.scope();
      if (!live || JSON.stringify(live) !== JSON.stringify(scope)) return undefined;
      return scope;
    };
    const custody = createWorkroomOwnerPairingCustody({
      db:this.db, directory,
      readScope:() => {
        const active = stillExact();
        return active && { issuer:active.issuer, conversationId:active.conversationId };
      },
    });
    const isExpectedOwner = (proof:BrowserProof) => !!stillExact() && matchesPairingOwner(serving,proof.ownerRef);
    const settings = serving.expectedDiscordOwnerId ? createSettingsOAuth({
      applicationId:scope.applicationId, expectedDiscordOwnerId:serving.expectedDiscordOwnerId,
    },isExpectedOwner) : undefined;
    const pairing = createWorkroomOwnerPairingHost({
      db:this.db, readPolicy:stillExact, stageVerifiedOwner:custody.stageVerifiedOwner,
      isExpectedOwner, settings,
      async verifyDiscordReceipt(receipt) {
        // Only the authenticated dedicated pairing return listener writes this
        // confirmation, after a same-interaction challenge and exact private
        // prompt verification. Enforce a short freshness window on browser
        // completion in addition to the durable exact-scope check.
        const age = Date.now() - receipt.confirmedAt.getTime();
        return !!stillExact()
          && Object.entries(scope).every(([key,val]) => receipt.scope[key as keyof typeof scope] === val)
          && Number.isFinite(age) && age >= 0 && age <= 120_000
          && receipt.interactionId !== receipt.privateMessageId;
      },
    });
    const expired = await pairing.clearExpired();
    if (!expired) throw new Error('Protected Workroom pairing database unavailable');
    const listener = await startWorkroomOwnerPairingReturnPath({ socketPath, pairing });
    try {
      if (operatorPath && !serving.requestAdmission) this.#operator = await startWorkroomPairingOperator(operatorPath, {
        open:pairing.open, status:pairing.status, bindLaunchControl:pairing.bindLaunchControl,
        disposeExact:pairing.disposeExact, publishPreparedFile:custody.publishPreparedFile,
      });
    } catch(error) {
      await listener.close();
      throw error;
    }
    this.#listener = listener;
    this.#settings = settings;
    this.#core = pairing;
    this.#custody = custody;
    if (serving.requestAdmission) {
      try {
        this.#withdraw=armRequestAdmission(file,digest,
          (socket,attest)=>this.serveAdmittedRequest(socket,attest));
      } catch {
        await this.onModuleDestroy();
        throw new Error('Protected request startup refused');
      }
    }
  }

  async onModuleDestroy() {
    this.#withdraw?.();
    this.#withdraw=undefined;
    const listener = this.#listener;
    const operator = this.#operator;
    this.#operator = undefined;
    const pairing = this.#core;
    this.#listener = undefined;
    this.#settings = undefined;
    this.#core = undefined;
    this.#custody = undefined;
    this.#serving = undefined;
    this.#requestStream?.destroy();
    this.#requestStream = undefined;
    await Promise.all([listener?.close(),operator?.close()]);
    await pairing?.clearExpired();
  }

  async serveAdmittedRequest(socket: Socket, assertAttested: () => void): Promise<void> {
    const core = this.#core;
    const scope = this.scope();
    if (!core || !scope || this.#requestStream || socket.destroyed || !socket.writable) {
      socket.destroy();
      return;
    }
    const assertCurrent = () => {
      assertAttested();
      if (this.#core !== core || this.scope() !== scope || this.#requestStream !== socket) {
        throw new Error('Protected Workroom pairing request is no longer current');
      }
    };
    this.#requestStream = socket;
    try {
      assertCurrent();
      await serveWorkroomPairingRequestStream(socket,core,assertCurrent);
    } catch {
      socket.destroy();
    } finally {
      if (this.#requestStream === socket) this.#requestStream = undefined;
    }
  }

  async startSettings(id:string, proof:BrowserProof) {
    const deadline = await this.#core?.settingsDeadline(id,proof);
    return deadline && this.#settings ? this.#settings.start(id,deadline,proof) : null;
  }

  async exchangeSettings(state:string, code:string, proof:BrowserProof) {
    const result = await this.#settings?.exchange(state,code,proof);
    return result && await this.#core?.settingsDeadline(result.transactionId,proof) ? result : null;
  }

  confirmSettings(id:string, confirmation:string, proof:BrowserProof) {
    return this.#core?.completeSettings(id,{...proof,confirmation}) ?? null;
  }

  startOwner(proof: BrowserProof) {
    const admission = this.#withdraw;
    if (!this.#serving?.requestAdmission || !admission || !this.scope()) return null;
    return this.#core?.startOwner({ ...proof, assertCurrent: () => {
      if (this.#withdraw !== admission) throw new Error('Pairing unavailable');
      admission.assertAwaitingRequest();
      proof.assertCurrent();
    } }) ?? null;
  }

  beginBrowser(...args: Parameters<Core['beginBrowser']>) {
    return this.#core?.beginBrowser(...args) ?? null;
  }

  browserConfirmation(...args: Parameters<Core['browserConfirmation']>) {
    return this.#core?.browserConfirmation(...args) ?? null;
  }

  completeBrowser(...args: Parameters<Core['completeBrowser']>) {
    return this.#core?.completeBrowser(...args) ?? null;
  }

  // Only the protected host operator/worker may call this. Deliberately no
  // HTTP routes, interactive agent inputs, or ordinary MCP tools for these.
  hostControls() {
    const pairing = this.#core;
    const custody = this.#custody;
    if (!pairing || !custody || !this.scope()) return;
    return Object.freeze({
      open:pairing.open, status:pairing.status, bindLaunchControl:pairing.bindLaunchControl, disposeExact:pairing.disposeExact,
      clearExpired:pairing.clearExpired, publishPreparedFile:custody.publishPreparedFile,
    });
  }
}
