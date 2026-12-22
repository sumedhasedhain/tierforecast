# Security

Report a vulnerability through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue. Only the latest version receives fixes.

tierforecast makes no network calls and needs no credentials. Inventories, policies and price tables are treated as untrusted input. Of most interest are ways to run code or load outside content through a report, to read or write files other than those named on the command line, or to exhaust memory with a small file.

Reports contain bucket and prefix names. While a versioned inventory is read, key names are also in a temporary folder, which is removed when the run ends. If the process is killed, delete `tierforecast-*` from your temporary folder.
