# Disposable macOS desktops

Use `app.platform: desktop` with `app.connect.cua.environment.kind: lume-vm` for a fresh macOS clone per session. The default desktop remains Linux with Xvfb. Use a dedicated Mac and a trusted, stopped Lume base image. Bugpatrol does not build the image. Pull request comparison still requires Xvfb.

```yaml
version: 1
app:
  platform: desktop
  setup:
    - copy: { from: build/Example.zip, to: "{{PRIVATE_DIR}}/Example.zip" }
    - on: env
      run: ditto -x -k "{{PRIVATE_DIR}}/Example.zip" /Applications
  connect:
    cua:
      bundleId: org.example.Editor
      environment:
        kind: lume-vm
        baseImage: qa-base
        network: nat-blocked
        guestLogs: ["/tmp/example.log"]
```

Use a guest account with write access to the install directory. Declare only logs that the app will create. A missing diagnostic makes collection incomplete. A setup capture such as `bundleId: "{{BUNDLE_ID}}"` can supply the identifier. With the existing `launch` field and no `bundleId`, setup must capture `BUNDLE_ID` for the manifest.

## Prepare the base

1. Configure auto-login for the guest account (default `lume`). Enable Remote Login with key-only authentication, including `PasswordAuthentication no` and `KbdInteractiveAuthentication no`. Verify that the user owns a loginwindow process and has a launchd GUI domain.
2. **Keep the private key out of source control.** Ignore `.bugpatrol/lume/` before generating a dedicated Ed25519 key pair there, or use absolute paths outside the repository. Install only the public key in the guest user's authorized keys. Use a private key readable only by the host runner and usable in batch mode.
3. Read the guest host public key from the trusted VM console. Put one line in the dedicated `known_hosts` file, for example `bugpatrol-lume-vm ssh-ed25519 <guest-public-key>`. Clones retain the base host key. The stable alias follows the key across IP changes. SSH and SCP ignore personal SSH configuration and disable forwarding.
4. Install a release-signed `/Applications/CuaDriver.app` and its CLI. Grant Accessibility, Screen Recording, System Events automation and direct-capture consent in that GUI session. Verify capture and check `cua-driver permissions status --json` for Accessibility, Screen Recording and `source.attribution` equal to `driver-daemon`. Recheck grants after changing the signed build.
5. Remove any automatic daemon login job. Shut the base down. Pin the versions you qualified using `environment.pinnedLumeVersion` and `cua.cuaDriverVersion`. Run `bugpatrol doctor` from the host. It checks host tools, flags, image, key files and the anchor. Guest grants and daemon mode are verified during the session.

## Block guest egress

**NAT alone permits outbound connections.** Install the anchor before booting a clone. Have the Mac administrator adapt the interface and addresses to a dedicated VM network. Verify the actual packet path, including IPv6, DHCP and any existing quick rules. The example assumes the host owns `192.168.64.1` on `bridge100`. Keep the host's existing system anchors.

In the filtering section of the active host pf configuration, before any matching pass rule, reference the anchor and load its file.

```pf
anchor "bugpatrol-lume" quick
load anchor "bugpatrol-lume" from "/etc/pf.anchors/bugpatrol-lume"
```

Example `/etc/pf.anchors/bugpatrol-lume` for a dedicated bridge with DHCP on the host

```pf
pass out quick on bridge100 inet proto tcp from 192.168.64.1 to 192.168.64.0/24 port 22 flags S/SA keep state
pass in quick on bridge100 inet proto udp from any port 68 to { 255.255.255.255, 192.168.64.1 } port 67
block drop in quick on bridge100 all
```

Enable pf and confirm the anchor is active and reachable from the main ruleset. The runner needs read access for `pfctl -a bugpatrol-lume -sr`. A listed rule alone cannot prove isolation. Qualify the targets on a trusted clean image first. Use a live HTTPS endpoint, a gateway that answers ping and a listening non-SSH host TCP port. The default guest route identifies the NAT host. Override `probeGatewayHost` with the LAN gateway when it differs.

Before guest setup, host-to-guest SSH must work and all three guest probes must be blocked. Reachability or inconclusive results stop the session with infrastructure exit 4. The probes sample the policy. They cannot establish that every possible destination is blocked.

**`network: open` allows guest access to the network, including potentially the host and LAN.** It skips the anchor check and blocking probes. Doctor warns, and explorer sessions and patrol runs record `guestNetwork: open`. Use only with trusted workloads.

## Configuration and lifecycle

All fields below belong to `environment` unless noted. Host paths can be absolute or relative to the project root.

| Field | Default or purpose |
| --- | --- |
| `baseImage` | Required stopped VM name |
| `lumeCommand`, `pinnedLumeVersion` | `lume`, optional exact version |
| `user`, `hostKeyAlias` | `lume`, `bugpatrol-lume-vm` |
| `sshKeyPath`, `knownHostsPath` | `.bugpatrol/lume/id_ed25519`, `.bugpatrol/lume/known_hosts` |
| `network`, `pfAnchor` | `nat-blocked`, `bugpatrol-lume` |
| `probePublicHost`, `probeGatewayHost`, `probeHostPort` | `https://1.1.1.1`, guest default gateway, `445` |
| `cuaDriverPath` | `/Users/lume/.local/bin/cua-driver` in the guest |
| `guestLogs` | Optional guest files and directories |
| `sessionTtlSeconds` | 7200, maximum 86400 |
| `startupCrashWaitMs` | 30000 ms to poll for a matching diagnostic after startup failure |

The shared Cua fields include `maxImageDimension` (0 for full size), `maxElements` (300), and `windowTitlePattern` (a validated regex distinct from the `windowTitle` substring). Both title filters apply to windows owned by the configured bundle, including child processes. A new open/save panel can take focus while the parent remains available. The driver reacquires the parent after dismissal. With `visibleOnly: true`, a target entirely outside the screenshot is refused. Actions on controls with no visible frame carry `accessibilityOnly` in the replay trail.

The default guest Cua Driver pin is `0.73.7`. Set `cuaDriverVersion` only for an independently qualified version. The macOS adapter requests structured elements and requires a valid scoped PNG. The recorded SwiftUI fixture contains the accessibility response from a host without direct capture consent. Tests supply separate PNG geometry for successful captures and check rejection of the invalid capture.

The clone has no shared directories, clipboard, audio device, display window or VNC. SCP transfers validated project artifacts. Guest commands run in the login shell with only their explicit environment additions. After setup, a per-clone LaunchAgent starts the bounded driver for the target bundle and the system open/save panel. On each restart the agent converts the fixed expiry to Cua's remaining timeout. The VM provides isolation even when an app can run shell commands.

Explorer diagnostics go under the session's `logs/` directory. They include declared logs and only new DiagnosticReports `.ips` files. Treat these files as private. Fake-executable tests cover orchestration. Qualify networking, GUI grants, scoped capture and out-of-scope app refusal on the target Mac before relying on the image.

The project ledger at `.bugpatrol/runs/environments.jsonl` permits one clone. Only dead owners' ledger entries are swept. Teardown stops the clone, force-deletes it and checks the VM list. If deletion cannot be confirmed, provisioning stays blocked. An administrator must verify the owner is gone and the exact recorded VM is absent before clearing the adjacent `environments.jsonl.failed` marker. Never delete VMs by prefix.


## Native qualification

On a dedicated Mac with the prepared image, Xcode command line tools and the default SSH paths, run from the repository root.

```sh
BUGPATROL_E2E_MACOS=1 BUGPATROL_LUME_BASE=qa-base pnpm vitest run packages/drivers/src/cua/macos-qualification.test.ts
```

Use an English guest for the Open and Cancel labels. The test builds a temporary SwiftUI app, checks the blocked egress probe, installs the app, exercises typing, clearing and both folder picker outcomes, checks refusal of an unrelated launch, and verifies clone deletion. Keep the test log with the image qualification record.
