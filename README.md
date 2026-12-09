# WxCC Auto-Available + Exclusive Channel Headless Widget (v1.1)

A headless Webex Contact Center Desktop widget that:

1. **Makes agents Available on login, on the right channel for each agent.** It reads the agent's assigned channels and makes the highest-priority one Available.
   Default priority: **voice (telephony) > chat > email > social > custom messaging**.
   - Agent has only chat → chat (and custom messaging, if assigned)
   - Agent has only email → email
   - Agent has voice and other channels → voice

   It runs once per login session. A browser reload doesn't override an agent who chose to go Idle.
2. **Exclusive channel mode.** When a channel becomes Available, every channel outside its group is set to Idle. Only one channel (or linked group) is active at a time.
3. **Linked channels.** Chat and custom messaging move together by default:
   - Enabling chat also makes custom messaging Available, and the other way round.
   - Setting chat Idle also sets custom messaging Idle (`linkIdleState`).

## How assigned channels are detected
In order:
1. `$STORE.agent.channelsStatesMap`, bound in the layout.
2. `$STORE.agent.channels` counts (`voiceCount`, `chatCount`, …).
3. The relogin snapshot (`channelsMap`).

If none of these return anything, the widget tries the priority list in order until the server accepts a channel.

## Custom messaging: important
The public SDK method `stateChangeV2` (`@wxcc-desktop/sdk` 3.0.1) only accepts `telephony | chat | email | social`.
For `customMessaging`, the widget calls the Desktop's internal AQM service (`agentStateInfo.SERVICE.aqm.agent.stateChangeV2`). This is the same call the Desktop's own channel toggle makes.
- This route is **undocumented** and not covered by Cisco's public SDK contract.
- Test it in UAT and test again after every Desktop or SDK upgrade.
- To turn it off, set `useInternalApiForCustomMessaging: false`. Everything else keeps working; custom messaging is just no longer switched.
- Calls on this route show up in the console as `int ...`. Failures are logged and don't block the other channels.

## Files
| Path | Purpose |
|---|---|
| `src/auto-available-widget.js` | Widget source |
| `dist/auto-available-widget.js` | Built bundle. Host this file on HTTPS |
| `layout/headless-auto-available.json` | Headless block, including the `$STORE` bindings |
| `tools/merge-layout.cjs` | Adds the block to your existing layout JSON |

## Deploy
1. `npm install && npm run build`. The bundle is already built in `dist/`.
2. Host `dist/auto-available-widget.js` on HTTPS.
3. Download the team's current Desktop Layout from **Control Hub → Contact Center → Desktop Layouts**.
4. Merge:
   `node tools/merge-layout.cjs MyTeamLayout.json https://your-host/auto-available-widget.js MyTeamLayout-auto.json <idleAuxCodeId>`
5. Upload the output file to the team. Agents must sign out and sign in again.

## Properties
| Property | Default | Notes |
|---|---|---|
| `channelsStatesMap` | `$STORE.agent.channelsStatesMap` | Keep this binding. It is how the widget learns the agent's channels |
| `channels` | `$STORE.agent.channels` | Backup source for channel counts |
| `autoAvailableOnLogin` | `true` | |
| `loginPriority` | telephony, chat, email, social, customMessaging | First assigned channel in this list is made Available at login |
| `exclusiveChannelMode` | `true` | `false` = make all assigned channels Available at login, no exclusivity |
| `managedChannels` | all five | Channels the exclusive rule applies to |
| `linkedChannelGroups` | `[["chat","customMessaging"]]` | Channels that move together. Add more groups if needed, e.g. `["email","social"]` |
| `linkIdleState` | `true` | Idle on one member sets the whole group Idle |
| `idleAuxCodeId` | `""` | Idle code ID used when the widget switches a channel off. If empty, it uses the tenant default. A dedicated code such as "Channel Switch" is recommended |
| `loginDelayMs` | `5000` | Lets the WebRTC/station login settle before auto-available |
| `useInternalApiForCustomMessaging` | `true` | See the Custom messaging section above |

## Limitations
- **Channel-level agent state must be enabled on the tenant.** If it isn't, the widget falls back to whole-agent Available at login and turns exclusive mode off.
- **A channel with a live contact** goes into pending Idle and becomes Idle after wrap-up. It doesn't drop the contact.
- **Supervisor changes count too.** A supervisor making a second channel Available is treated like an agent toggle.
- **RONA on chat** sets the chat group Idle, so custom messaging also goes Idle when `linkIdleState=true`.

## Test checklist
| Agent setup | Expected after login |
|---|---|
| Voice only | Voice Available |
| Chat only | Chat Available |
| Chat + custom messaging | Both Available |
| Email only | Email Available |
| Voice + digital | Voice Available, the rest Idle |

| Agent action | Expected |
|---|---|
| Turn chat on | Voice goes Idle, custom messaging goes Available |
| Turn email on | Chat and custom messaging go Idle |
| Turn chat off | Custom messaging goes Idle |
| Reload while Idle | Stays Idle |
| Log out and log in | Auto-available runs again |

Console (F12): filter on `auto-available-widget`.
