# OutboundXray privacy policy

OutboundXray exists to show you what websites send about you, so it is built to send nothing about you itself.

## What OutboundXray collects

Nothing leaves your computer. OutboundXray has no server, no analytics, no crash reporting and makes no network requests of its own.

## What OutboundXray reads, and why

Only while you are scanning a tab (you start and stop it yourself):

- **The requests that tab sends**: addresses, headers, cookie names and request bodies, so it can show you what was sent and to whom. For cookies, their security settings (HttpOnly, Secure, SameSite) are noted too, so it can warn you when the site's login cookies lack them. Cookie values are never kept.
- **Text you type into that tab's fields**, so it can tell you if that text (or a hashed copy of it) is sent somewhere. Password fields, one-time-code fields and payment-card fields are never read.
- **Whether the page has password, one-time-code or payment-card fields**, and the addresses of the scripts the page loads, so it can warn you when other companies' scripts run on the same page as such a field. Only the fact that such a field exists is noted, never what is in it.
- **Whether the page shows a cookie banner, and when it went away** (not which choice you made), and **whether your browser sends a Global Privacy Control signal** (the `Sec-GPC` request header; no other header of the page's own request is kept), so it can tell you which companies got data before you answered the banner or despite that signal.
- **Whether a request carries a password**: a field named like a password (such as `password` or `pwd`) in a web address, or in the body of a request to an unencrypted (http:) address, and whether the page's password fields would send to an http: address. Only the address's host and the field's name are noted, never the password.

**Background watch** is on by default, and you can turn it off at the bottom of the side panel. While it is on, for every tab:

- **Requests sent to other companies**: their addresses and request bodies, so the toolbar icon can show the page's grade. Requests to the site itself are not kept. Cookies, headers, responses and live-connection messages are not read.
- **Text you type into fields**, with the same exceptions as above, so it can warn you (with a notification) if that text, an email address or a phone number is sent to another company.
- **Whether the page has password, one-time-code or payment-card fields**, and the addresses of the scripts it loads (including the site's own), for the same warning as above. Never what is in those fields.
- **Whether the page shows a cookie banner, and when it went away, and whether your browser sends Global Privacy Control**, for the same warnings as above. Only the `Sec-GPC` header of the page's own request is looked at.
- **Whether a request carries a password**, as above, including requests to the site itself. Only the host and the field's name are noted, never the password.

## Where it is kept

In the extension's memory only. Typed text is discarded as soon as you stop scanning or close the tab, and for background watch, when you close the tab or turn background watch off. Captured requests are kept for the open tab until you clear them, start a new scan, or close the tab. Background watch keeps at most the last 300 requests to other companies per tab, and forgets a tab's requests when it loads a new page. Nothing is written to disk, except two things. First, a list of which tab IDs are being scanned. Second, while background watch is on, each tab's background-watch data. Both are kept in Chrome's session storage, which lives in memory and is cleared when Chrome quits, so a restarted extension can carry on. Two choices of yours are saved on your computer until you change them or remove the extension: whether background watch is on, and the domains you have marked with “Count it as part of” a site. For each mark, only the two names are saved, such as zillow.com and zg-api.com. Click Undo next to a domain to remove its mark.

**Export JSON** writes the captured requests to a file only when you click it.

## Permissions

| Permission | Why |
|---|---|
| `debugger` | Read full outgoing requests, including bodies, WebSocket messages and requests from embedded frames, for the tab you scan |
| `<all_urls>` host access | Run the typed-text watcher on the pages you scan, and on every page while background watch is on, and read tab addresses |
| `sidePanel` | Show the results next to the page |
| `storage` | Remember which tabs are being scanned if Chrome restarts the extension, whether background watch is on, and which domains you marked as part of a site |
| `webRequest` | Background watch only: see the addresses and bodies of requests pages send to other companies, without the debugging bar |
| `notifications` | Background watch only: tell you when personal information leaves a page |

## Contact

Questions or concerns: open an issue on the project's GitHub repository.
