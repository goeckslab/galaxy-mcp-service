import { createHash } from "node:crypto";

const styles = `
:root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue","Segoe UI",sans-serif;
--display:-apple-system,BlinkMacSystemFont,"SF Pro Display","Helvetica Neue","Segoe UI",sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,monospace;
--text:light-dark(#1d1d1f,#f5f5f7);--secondary:light-dark(#6e6e73,#a1a1a6);--tertiary:light-dark(#86868b,#7c7c80);--page:light-dark(#fbfbfd,#000);
--surface:light-dark(#fff,#1c1c1e);--raised:light-dark(#f5f5f7,#2c2c2e);--row:light-dark(rgba(0,0,0,.035),rgba(255,255,255,.06));
--line:light-dark(rgba(0,0,0,.08),rgba(255,255,255,.1));--strong:light-dark(rgba(0,0,0,.14),rgba(255,255,255,.2));
--accent:light-dark(#1d1d1f,#f5f5f7);--on-accent:light-dark(#fff,#1d1d1f);--link:light-dark(#0066cc,#2997ff);
--success:light-dark(#248a3d,#30d158);--busy:light-dark(#9a6700,#ffd60a);--orange:light-dark(#c93400,#ff9f0a);--danger:light-dark(#d70015,#ff453a);
--glow:light-dark(rgba(255,204,0,.13),rgba(255,204,0,.08));
--shadow:0 1px 1px light-dark(rgba(0,0,0,.03),rgba(0,0,0,.4)),0 12px 32px -8px light-dark(rgba(0,0,0,.12),rgba(0,0,0,.6))}
*{box-sizing:border-box}
body{margin:0;color:var(--text);background:radial-gradient(1100px 520px at 50% -140px,var(--glow),transparent 70%) no-repeat,var(--page);line-height:1.5;-webkit-font-smoothing:antialiased;font-size:17px}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline;text-underline-offset:3px}
:focus-visible{outline:2px solid var(--link);outline-offset:3px;border-radius:8px}
.wrap{max-width:920px;margin:0 auto;padding-inline:max(22px,env(safe-area-inset-left)) max(22px,env(safe-area-inset-right))}
.skip{position:absolute;left:12px;top:-80px;padding:10px 14px;border-radius:10px;background:var(--surface);color:var(--text)}.skip:focus{top:12px}
.bar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding-block:16px}
.brand{display:flex;align-items:center;gap:10px;color:var(--text);font-size:.94rem;font-weight:600;letter-spacing:-.01em}.brand:hover{text-decoration:none}
.brand small{margin-left:6px;color:var(--tertiary);font-size:.94rem;font-weight:400}
.mark{display:grid;place-items:center;flex:none;width:30px;height:30px;border:1px solid var(--line);border-radius:9px;background:#fff}.mark img{display:block;width:22px;height:22px}
nav{display:flex;gap:22px;flex-wrap:wrap;font-size:.8rem}nav a{color:var(--secondary)}nav a:hover{color:var(--text);text-decoration:none}
h1,h2{font-family:var(--display);text-wrap:balance}
.hero{padding-block:72px 24px;text-align:center}
.hero h1{margin:0 auto;max-width:13em;font-size:clamp(2.5rem,6.4vw,4.4rem);font-weight:700;letter-spacing:-.045em;line-height:1.04}
.hero .lead{margin:20px auto 0;max-width:30em;color:var(--secondary);font-size:clamp(1.08rem,2vw,1.3rem);line-height:1.45;letter-spacing:-.01em}
.actions{display:flex;justify-content:center;flex-wrap:wrap;gap:12px;margin-top:30px}
.button{display:inline-flex;align-items:center;min-height:44px;padding:10px 22px;border-radius:980px;color:var(--link);font-size:.94rem;font-weight:500}
.button:hover{text-decoration:none}.button.primary{color:var(--on-accent);background:var(--accent)}.button.primary:hover{opacity:.86}
.button.plain:hover{text-decoration:underline}
.clients-line{margin:22px 0 0;color:var(--tertiary);font-size:.8rem;letter-spacing:.01em}
.stage{max-width:640px;margin:56px auto 0;padding:22px;border:1px solid var(--line);border-radius:24px;background:color-mix(in srgb,var(--surface) 70%,transparent);box-shadow:var(--shadow);text-align:left}
.demo{max-width:none;padding:10px;border-radius:22px}.demo picture,.demo img{display:block;width:100%;height:auto;border-radius:14px}
.ask{width:fit-content;max-width:80%;margin:0 0 14px auto;padding:9px 15px;border-radius:18px;background:var(--raised);font-size:.92rem}
.reply{margin:0 0 12px;color:var(--secondary);font-size:.9rem}
.card{border:1px solid var(--line);border-radius:14px;background:var(--surface);box-shadow:0 1px 2px light-dark(rgba(0,0,0,.04),rgba(0,0,0,.3))}
.ui{padding:14px}.ui header{display:flex;align-items:center;justify-content:space-between;gap:12px}.ui .who{display:flex;align-items:center;gap:10px;min-width:0}
.ui h3{margin:0;font-size:.98rem;font-weight:600;letter-spacing:-.02em}.ui .site{color:var(--secondary);font-size:.74rem}
.ui ul{margin:10px 0 0;padding:0;list-style:none;border-top:1px solid var(--line)}
.ui li{display:flex;align-items:center;gap:12px;padding:7px 4px;border-bottom:1px solid var(--line)}
.kind{display:grid;place-items:center;flex:none;width:32px;height:32px;border-radius:8px;background:var(--row);color:var(--secondary);font:600 .58rem/1 var(--mono);text-transform:uppercase}
.ui .name{flex:1;min-width:0;overflow:hidden;font-size:.84rem;font-weight:550;text-overflow:ellipsis;white-space:nowrap}.ui .meta{flex:none;color:var(--secondary);font-size:.7rem;line-height:1.3;text-align:right}
.ok{color:var(--success);font-weight:600}.busy{color:var(--busy);font-weight:600}
.busy::before{content:"";display:inline-block;width:6px;height:6px;margin-right:5px;border-radius:50%;background:currentColor;vertical-align:.1em;animation:pulse 1.6s ease-in-out infinite}
@keyframes pulse{50%{opacity:.25}}@media(prefers-reduced-motion:reduce){.busy::before{animation:none}}.wait{color:var(--secondary);font-weight:600}
section{padding-block:72px 0}
.section-head{max-width:34em;margin:0 auto 36px;text-align:center}
h2{margin:0;font-size:clamp(1.8rem,3.6vw,2.5rem);font-weight:700;letter-spacing:-.035em;line-height:1.1}
.section-head p{margin:12px 0 0;color:var(--secondary);font-size:1.05rem}
.bento{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.tile{display:flex;flex-direction:column;gap:18px;min-width:0;padding:24px;border-radius:22px;background:var(--surface);border:1px solid var(--line)}
.tile h3{margin:0;font-size:1.06rem;font-weight:600;letter-spacing:-.02em}.tile p{margin:4px 0 0;color:var(--secondary);font-size:.9rem}
.tile .ui{margin-top:auto;padding:0;border:0;box-shadow:none;background:none}.tile .ui ul{margin:0}
.scores{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.report header{padding:0 4px}
.score{padding:16px 6px;border-radius:12px;background:color-mix(in srgb,currentColor 8%,transparent);text-align:center}
.score strong{display:block;font-size:1.35rem;letter-spacing:-.02em}.score span{font-size:.64rem;font-weight:650;letter-spacing:.06em;text-transform:uppercase}
.pass{color:var(--success)}.warn{color:var(--orange)}.fail{color:var(--danger)}
.setup{padding:8px;border-radius:24px}
.seg{display:flex;gap:2px;overflow-x:auto;padding:3px;border-radius:12px;background:var(--raised);scrollbar-width:none}
.seg input{position:absolute;opacity:0;pointer-events:none}
.seg label{flex:1 0 auto;padding:7px 14px;border-radius:9px;color:var(--secondary);font-size:.84rem;font-weight:500;text-align:center;white-space:nowrap;cursor:pointer}
.seg input:checked+label{color:var(--text);background:var(--surface);box-shadow:0 1px 3px light-dark(rgba(0,0,0,.1),rgba(0,0,0,.5))}
.seg input:focus-visible+label{outline:2px solid var(--link);outline-offset:1px}
.panel{display:none;padding:22px 18px 18px}
.setup:has(#c-claude:checked) .p-claude,.setup:has(#c-code:checked) .p-code,.setup:has(#c-codex:checked) .p-codex,.setup:has(#c-chatgpt:checked) .p-chatgpt,.setup:has(#c-grok:checked) .p-grok,.setup:has(#c-other:checked) .p-other{display:block}
.panel ol{margin:0;padding-left:20px;font-size:.95rem}.panel li+li{margin-top:6px}.panel p{margin:10px 0 0;color:var(--secondary);font-size:.9rem}
code{padding:.1em .38em;border-radius:6px;background:var(--row);font:.84em/1.4 var(--mono);overflow-wrap:anywhere}
pre{margin:0;padding:14px 16px;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:12px;background:var(--raised);font:.82rem/1.6 var(--mono)}pre code{padding:0;background:none;font:inherit}
.then{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-top:16px}
.then .tile{gap:12px}.step{color:var(--tertiary);font-size:.74rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase}
.sites{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin:0;padding:0;list-style:none}
.sites a{display:inline-flex;align-items:baseline;gap:8px;padding:9px 16px;border:1px solid var(--line);border-radius:980px;background:var(--surface);color:var(--text);font-size:.9rem;font-weight:500}
.sites a:hover{text-decoration:none;border-color:var(--strong)}.sites span{color:var(--tertiary);font-size:.78rem;font-weight:400}
.more{margin:18px 0 0;text-align:center;font-size:.9rem}
.fine{max-width:44em;margin:72px auto 0;color:var(--tertiary);font-size:.78rem;text-align:center}
.prose{max-width:700px;padding-block:48px 8px}.eyebrow{margin:0 0 10px;color:var(--tertiary);font-size:.76rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase}
.prose h1{margin:0;font-size:clamp(2.2rem,5vw,3rem);font-weight:700;letter-spacing:-.04em;line-height:1.08}.prose .lead{margin:16px 0 8px;color:var(--secondary);font-size:1.15rem}
.prose h2{margin:40px 0 8px;font-size:1.3rem;letter-spacing:-.025em}.prose p,.prose li{font-size:.97rem;line-height:1.6}.prose p{margin:10px 0}.prose li{margin:6px 0}
footer{margin-top:80px;border-top:1px solid var(--line);color:var(--tertiary);font-size:.76rem}
footer .wrap{display:flex;justify-content:space-between;gap:12px 24px;flex-wrap:wrap;padding-block:20px 28px}footer p{margin:0}footer nav{font-size:.76rem}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media(max-width:820px){.bento{grid-template-columns:1fr}.then{grid-template-columns:1fr}.hero{padding-top:48px}section{padding-top:56px}}
@media(max-width:560px){.seg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}.seg label{padding-inline:6px}}
@media(max-width:480px){.stage{padding:14px;border-radius:20px}.panel{padding:18px 8px 10px}.tile{padding:20px}}
`;

const issues = '<a href="https://github.com/galaxyproject/galaxy-hosted-plugin/issues">GitHub Issues</a>';
const contact = '<a href="https://docs.google.com/forms/d/e/1FAIpQLScT1Wdt9Zc4Jp1uXTj4gEHyKL7jF7gTCBApI16ojtzljYZlGA/viewform">private contact form</a>';
const connections = '<a href="https://mcp.galaxyproject.org/connections">manage Galaxy connections</a>';
const pages = {
  "/": {
    title: "Galaxy — Your analyses, in conversation",
    content: `<div class="wrap"><section class="hero"><h1>Your Galaxy analyses, in conversation.</h1>
<p class="lead">Browse histories, run tools and read results from your AI chat. Jobs run on your Galaxy site.</p>
<div class="actions"><a class="button primary" href="#install">Get started</a><a class="button plain" href="https://github.com/galaxyproject/galaxy-hosted-plugin">View on GitHub ›</a></div>
<p class="clients-line">Claude · ChatGPT · Codex · Grok</p>
<figure class="stage demo"><picture><source srcset="/conversation-still.webp" media="(prefers-reduced-motion: reduce)"><img src="/conversation-demo.webp" width="1365" height="1230" alt="One conversation in Claude: a request to compare two yeast RNA-seq conditions, then the DESeq2 run status, the Galaxy history, a volcano plot, a heatmap, the annotated results table and a short answer."></picture></figure></section>
<section aria-labelledby="what"><div class="section-head"><h2 id="what">Everything stays in Galaxy.</h2><p>Your data, tools and jobs. The assistant just does the clicking.</p></div>
<div class="bento"><article class="tile"><div><h3>Find your work</h3><p>Histories and datasets, by name.</p></div>
<div class="card ui"><ul><li><span class="kind">fq</span><span class="name">reads_R1.fastq.gz</span><span class="meta"><span class="ok">ok</span></span></li><li><span class="kind">bam</span><span class="name">aligned.bam</span><span class="meta"><span class="ok">ok</span></span></li><li><span class="kind">tsv</span><span class="name">counts.tsv</span><span class="meta"><span class="ok">ok</span></span></li></ul></div></article>
<article class="tile"><div><h3>Run tools and workflows</h3><p>On Galaxy, with your account.</p></div>
<div class="card ui"><ul><li><span class="kind">job</span><span class="name">STAR</span><span class="meta"><span class="ok">ok</span></span></li><li><span class="kind">job</span><span class="name">featureCounts</span><span class="meta"><span class="busy">running</span></span></li><li><span class="kind">job</span><span class="name">DESeq2</span><span class="meta"><span class="wait">queued</span></span></li></ul></div></article>
<article class="tile"><div><h3>Read the results</h3><p>Reports as interactive cards.</p></div>
<div class="card ui report"><header><div class="who"><span class="kind">qc</span><div><h3>FastQC report</h3><div class="site">reads_R1.fastq.gz</div></div></div></header><div class="scores"><div class="score pass"><strong>9</strong><span>Pass</span></div><div class="score warn"><strong>2</strong><span>Warn</span></div><div class="score fail"><strong>0</strong><span>Fail</span></div></div></div></article></div></section>
<section id="install" aria-labelledby="install-title"><div class="section-head"><h2 id="install-title">Set up in a minute.</h2><p>Install the plugin, sign in, ask.</p></div>
<div class="card setup"><div class="seg" role="radiogroup" aria-label="Your app"><input type="radio" name="client" id="c-claude" checked><label for="c-claude">Claude</label><input type="radio" name="client" id="c-code"><label for="c-code">Claude Code</label><input type="radio" name="client" id="c-codex"><label for="c-codex">Codex</label><input type="radio" name="client" id="c-chatgpt"><label for="c-chatgpt">ChatGPT</label><input type="radio" name="client" id="c-grok"><label for="c-grok">Grok</label><input type="radio" name="client" id="c-other"><label for="c-other">Other</label></div>
<div class="panel p-claude"><ol><li>Click <strong>Customize</strong>, then <strong>Plugins → Add → Add marketplace</strong>.</li><li>Enter <code>galaxyproject/galaxy-hosted-plugin</code>, click <strong>Sync</strong>, then <strong>Add</strong> next to Galaxy.</li><li>Connect Galaxy in the plugin's <strong>Connectors</strong> tab.</li></ol></div>
<div class="panel p-code"><pre><code>/plugin marketplace add galaxyproject/galaxy-hosted-plugin
/plugin install galaxy-plugin@galaxy-plugins</code></pre><p>Then run <code>/mcp</code> to sign in.</p></div>
<div class="panel p-codex"><pre><code>codex plugin marketplace add galaxyproject/galaxy-hosted-plugin
codex plugin add galaxy-plugin@galaxy-plugins</code></pre><p>Sign in with <code>codex mcp login galaxy</code> if asked.</p></div>
<div class="panel p-chatgpt"><ol><li>Turn on <strong>Developer mode</strong>.</li><li>Create an app: URL <code>https://mcp.galaxyproject.org/mcp</code>, OAuth, client ID <code>galaxy-chatgpt</code>.</li></ol><p><a href="https://github.com/galaxyproject/galaxy-hosted-plugin#install">Add the skill too ›</a></p></div>
<div class="panel p-grok"><pre><code>grok plugin install 'galaxyproject/galaxy-hosted-plugin#plugins/galaxy-grok'</code></pre><p>Sign in from <code>/mcps</code>. Using Grok.com? <a href="https://github.com/galaxyproject/galaxy-hosted-plugin/blob/main/docs/grok.md">See the guide ›</a></p></div>
<div class="panel p-other"><p>Add a remote MCP server: <code>https://mcp.galaxyproject.org/mcp</code></p></div></div>
<div class="then"><article class="tile"><div><p class="step">Then</p><h3>Sign in with your API key</h3><p>On the <code>mcp.galaxyproject.org</code> page your app opens. Find the key in Galaxy under <strong>User → Preferences</strong>.</p></div></article>
<article class="tile"><div><p class="step">And ask</p><h3>“Show my recent Galaxy histories.”</h3><p>To add a site or disconnect, ask to “manage my Galaxy connections”.</p></div></article></div></section>
<section aria-labelledby="sites"><div class="section-head"><h2 id="sites">Bring your own account.</h2></div>
<ul class="sites"><li><a href="https://usegalaxy.org">Galaxy US <span>usegalaxy.org</span></a></li><li><a href="https://usegalaxy.eu">Europe <span>usegalaxy.eu</span></a></li><li><a href="https://usegalaxy.org.au">Australia <span>usegalaxy.org.au</span></a></li><li><a href="https://usegalaxy.fr">France <span>usegalaxy.fr</span></a></li><li><a href="https://usegalaxy.ca">Canada <span>usegalaxy.ca</span></a></li><li><a href="https://galaxy.cfdeworkspace.org">CFDE <span>galaxy.cfdeworkspace.org</span></a></li><li><a href="https://test.galaxyproject.org">Test server <span>test.galaxyproject.org</span></a></li></ul>
<p class="more"><a href="/support#request-site">Request another site ›</a></p></section>
<p class="fine">For non-sensitive research data only. Requested content passes through this service to your AI provider; do not connect clinical, regulated or identifiable human data, and check results yourself. <a href="/privacy">Privacy</a> · ${connections}</p></div>`,
  },
  "/support": {
    title: "Support — Galaxy",
    content: `<div class="wrap"><article class="prose"><p class="eyebrow">Galaxy · Help</p><h1>Support</h1><p class="lead">Help with connecting your account, viewing reports or understanding a failed request.</p>
<h2>Get help</h2><p>For bugs, installation help and feature requests, open an issue in ${issues}. Issues are public: include only non-sensitive, redacted information. There is no guaranteed support response time.</p>
<h2 id="private-contact">Privacy, deletion and account concerns</h2><p>Use the ${contact} to contact the service operator privately. It opens Google Forms and asks for a reply email and your request; no Google sign-in is required. Responses are not published or shared with other respondents. Do not include credentials, sensitive datasets or full chat transcripts. See the <a href="/privacy">privacy notice</a> for how contact records are handled.</p>
<h2 id="request-site">Request a Galaxy site</h2><p>The common-site list includes Galaxy US, Europe, Australia, France and Canada, the Galaxy test server and Galaxy CFDE. Find other public servers in the <a href="https://galaxyproject.org/use/">Galaxy server directory</a>. Other sites require publisher review; a directory listing alone does not enable a connection.</p>
<p>Open a site request in ${issues}. Include the site's canonical HTTPS URL, its name and hosting institution, a public operator contact or website, and your intended non-sensitive research use. You may include its Galaxy directory listing. Do not send API keys, passwords, OAuth tokens, private data or internal network addresses.</p>
<p>Review your request before posting it publicly. Sending a request does not automatically add the site or authorize an account. The publisher checks the site's public endpoint and compatibility before adding it. If enabled, each user must then authorize their own account through the secure connection form. There is no guaranteed approval or response time.</p>
<h2>What to include</h2><p>Tell us which AI client and Galaxy instance you use, what you expected, the approximate time, and the visible error message. Remove private data and unrelated chat titles from screenshots. Do not send passwords, API keys, OAuth tokens, raw sequencing files or sensitive research results.</p>
<h2>Connection problems</h2><p>Check that you selected the instance where your account exists and that your Galaxy API key is current. Authorizations last at most 30 days; you may need to reconnect. If a site's sign-in has expired, choose Sign in again for that site on the management page. Your AI client's custom-connector availability and the Galaxy instance's availability are independent of this service.</p>
<h2>A report card is blank</h2><p>A successful data request does not prove that the AI client displayed the card. Try reopening the conversation or use the history link in Galaxy. Ask the assistant to read a supported text report if interactive HTML is unavailable.</p>
<h2>An analysis is waiting or failed</h2><p>Check the existing job in Galaxy before resubmitting. Refreshing the status card does not launch another analysis. Galaxy queues, tool failures and account quotas are controlled by the selected instance.</p>
<h2>Change sites, disconnect or request deletion</h2><p>Ask your connected assistant to “manage my Galaxy connections.” The plugin creates a private five-minute link where you can add a site, connect a site with another account or a new API key, remove a site, or disconnect that client. New keys and sign-ins are verified and confirmed as when you first connected. The management page uses the plugin's current authorization, not a browser login cookie, and each action works only once. Removing an app alone may not send token revocation. Revoke the API key in Galaxy to immediately block further use of that key. These actions do not delete Galaxy data or cancel running jobs. For recovery-backup deletion, use the ${contact}.</p></article></div>`,
  },
  "/privacy": {
    title: "Privacy — Galaxy",
    content: `<div class="wrap"><article class="prose"><p class="eyebrow">Galaxy · Updated December 9, 2026</p><h1>Privacy notice</h1>
<p>This notice covers the Galaxy plugin and its hosted MCP and authorization services at <code>mcp.galaxyproject.org</code>, and at the original addresses <code>mcp.galaxymcp.org</code> and <code>auth.galaxymcp.org</code> while existing connections move over. For privacy questions, contact the service operator through the ${contact}. Your Galaxy instance and AI provider have their own policies.</p>
<h2>Information used to connect</h2><p>When you connect, the authorization service processes your selected instance, Galaxy API key, account identifier, requesting client's identifier, chosen permissions and authorization records. It uses your key to verify the Galaxy account. Where a site offers signing in instead of a key, the service receives that site's sign-in tokens, which also carry your name and email address; it uses them only to make your authorized requests and does not record your name or email separately. The key, sign-in tokens and stored authorization payloads are encrypted in the broker database; the running service necessarily handles decrypted credentials to make authorized requests. The raw key is not returned to the AI client as part of the connection.</p>
<h2>Information used for your requests</h2><p>At your request, the service retrieves account details, histories, dataset metadata, selected report content, tool or workflow information, and job status, or submits authorized analyses. These requests and results pass through the laboratory AWS-hosted service in Ohio, United States, and selected content is returned to your AI provider. It does not remain exclusively in Galaxy. Tool discovery may query public Galaxy and IWC resources; URL uploads cause the selected Galaxy instance to retrieve that URL. A file you choose with a card's Upload button is sent by your browser directly to the selected Galaxy instance; a file you attach to the chat and ask the assistant to upload is sent by your AI provider's code environment directly to that instance. In both cases this service receives the file's name and size, not its contents.</p>
<p>The broker stores connection state, not a separate archive of your research histories or reports. The AI provider can retain conversation content and tool results under its own policies. Galaxy retains uploaded data, analyses and outputs under that instance's policies.</p>
<h2>Optional analysis notifications</h2><p>If you ask a compatible client to monitor a specific existing analysis, the broker encrypts its subscription: selected site, run handle, callback address, callback signing secret, expiry and delivery state. An observed outcome includes the run name, execution status, check time and available history link, not a full report or dataset. It is sent to the verified callback supplied by your AI client. Monitoring never starts or cancels an analysis, and execution completion does not establish scientific correctness.</p><p>Each subscription lasts at most 24 hours or the underlying grant's remaining lifetime. Your client may renew it while monitoring remains enabled. Expiry stops delivery and expired live records are pruned periodically; acknowledged outcomes remain encrypted until expiry. Stop monitoring in your client, remove the authorized site or revoke the connection to remove the affected live subscriptions. A notification already in flight cannot be recalled. Encrypted recovery backups follow the retention described below.</p>
<h2>Support and private contact</h2><p>Ordinary support and site requests use ${issues}; your GitHub profile and posted content are public. Do not post account-specific privacy or deletion requests there. The ${contact} is hosted by Google Forms and collects the reply email you enter, your message and its submission time. The publisher uses these to handle your request and follow up. Form responses are restricted to the publisher and are not shown to other respondents; new-response notifications go to the publisher's mailbox. Google processes form data under its <a href="https://policies.google.com/privacy">privacy policy</a>. The form does not require Google sign-in, allow file uploads or save unfinished responses. Do not submit credentials, sensitive datasets or full chat transcripts.</p>
<h2>Retention</h2><ul><li><strong>Live connections:</strong> access tokens last 10 minutes; a connection has a fixed maximum lifetime of 30 days. Expired records stop authorizing requests and are periodically removed from the live database. Successful token revocation invalidates that grant and removes its saved credential.</li><li><strong>Operational logs:</strong> the service records limited request and error metadata, such as timestamps, request identifiers, method/tool names, client metadata and response codes. It is configured not to log request bodies, report content, passwords, keys or tokens. Container logs rotate by size, up to three 10 MB files per container, not by a fixed number of days.</li>
<li><strong>Usage counts:</strong> to know how many people use the service and which tools they call, the service keeps counts, not a record of anyone's use. For each tool call it stores the tool, the client, the site and whether the call succeeded, without any account. To count people, it holds a keyed hash of each connection's account identifier only for the current day and month, then keeps just the number of users. A list of these hashes, with no dates, tools or sites, is kept to tell new users from returning ones. Tool arguments, history and dataset names, and report or conversation content are never recorded.</li><li><strong>Recovery backups:</strong> encrypted recovery copies are maintained manually and may outlast the 30-day live connection period. They currently have no automatic time-based expiry and remain until the operator replaces or removes them. Contact us to request deletion from recovery copies as well as live records.</li><li><strong>Contact records:</strong> form responses, notification emails and support correspondence remain in the publisher's Google account or mailbox while needed for the request and its follow-up, or until a deletion request is completed. They have no automatic time-based expiry. You can request their deletion through the private form. Public GitHub issues follow GitHub's retention and account controls.</li></ul>
<h2>Your controls</h2><p>You choose the connected account, instance and permitted access. Ask a connected assistant to ${connections}; it creates a private five-minute link from that plugin's current authorization. The page does not use a browser login cookie or display saved API keys, and its action tokens are one-use. A client can also revoke its access or refresh token, but simply uninstalling an app does not guarantee it sends revocation. To immediately stop any future use of a Galaxy API key, revoke it in Galaxy. To request deletion from recovery backups, use the ${contact}. Disconnecting does not delete Galaxy data, AI conversations or already submitted jobs.</p>
<h2>Scope and limitations</h2><p>The public information pages have no analytics scripts or advertising. The authorization service uses cookies to complete sign-in. This is a research service, not a clinical or regulated-data service. Do not connect data that requires protections or agreements this service does not provide. Changes to this notice will be posted here with an updated date.</p></article></div>`,
  },
  "/terms": {
    title: "Terms of use — Galaxy",
    content: `<div class="wrap"><article class="prose"><p class="eyebrow">Galaxy · Updated November 12, 2026</p><h1>Terms of use</h1>
<p>These terms describe use of the Galaxy plugin and hosted MCP service. See <a href="/support">support</a> for public help and private contact options. Review these terms and the <a href="/privacy">privacy notice</a> before connecting an account.</p>
<h2>Research use</h2><p>This service connects a compatible AI client to an account you control on an approved Galaxy instance. Use it only for authorized, non-sensitive research. It is not intended for clinical decisions, regulated data, identifiable human-subject data or other restricted information. It is not designed for children under 13.</p>
<h2>Your account and permissions</h2><p>Connect only an account and data you are authorized to use. Keep your credentials private, review requested permissions, and comply with your Galaxy instance's terms, quotas and acceptable-use rules, your AI provider's terms, applicable law, and dataset or tool licenses. Do not use the service to obtain unauthorized access, evade restrictions, disrupt other users, or conduct prohibited analyses.</p>
<h2>Analyses and results</h2><p>Review input selection, tool versions, parameters and destination history before requesting execution. Submitted work runs on the selected Galaxy instance and may consume your storage or compute quota. Inspect an existing job before retrying to avoid duplicate execution. A completed job does not establish scientific correctness; independently verify results and AI interpretations. Disconnecting does not necessarily cancel running jobs.</p>
<h2>Availability</h2><p>Features and supported clients or instances may change. Interactive cards depend on the AI host and may fail to display or reopen. No uptime, recovery time, support response time or scientific accuracy guarantee is offered. Maintain your own copies of important data and workflows in appropriate storage.</p>
<h2>Stopping use</h2><p>You may stop using the plugin, ${connections}, or revoke your Galaxy API key. See <a href="/support">support</a> for the difference between removing a client app and revoking its server-side authorization. Access may be restricted when needed to protect the service or address misuse. Changes to these terms will be published on this page.</p></article></div>`,
  },
};

export const publicPagePaths = Object.keys(pages);
export const publicPageCsp = `default-src 'none'; img-src 'self'; style-src 'sha256-${createHash("sha256").update(styles).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export function publicPage(path: string): string | undefined {
  const page = Object.hasOwn(pages, path) ? pages[path as keyof typeof pages] : undefined;
  if (!page) return undefined;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${page.title}</title><link rel="icon" type="image/png" href="/favicon.png"><meta name="description" content="Connect your Galaxy account to an AI assistant for research histories, tools and supported reports."><style>${styles}</style></head><body><a class="skip" href="#main">Skip to content</a><header><div class="wrap bar"><a class="brand" href="/" aria-label="Galaxy home"><span class="mark"><img src="/favicon.png" alt=""></span><span>Galaxy<small>for AI assistants</small></span></a><nav aria-label="Main navigation"><a href="/#install">Get started</a><a href="/support">Support</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav></div></header><main id="main">${page.content}</main><footer><div class="wrap"><p>Published by the <a href="https://galaxyproject.org">Galaxy Project</a> from Penn State University, Johns Hopkins University, Moffitt Cancer Center and Cleveland Clinic.</p><nav aria-label="Footer"><a href="/support">Support and contact</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="https://github.com/galaxyproject/galaxy-hosted-plugin">GitHub</a></nav></div></footer></body></html>`;
}
