# Browser bookmarklet capture

DropKeep can capture a web page without a browser extension.

1. Open **Settings → Browser capture bookmarklet**.
2. Confirm the DropKeep app URL is correct for this deployment.
3. Copy the generated bookmarklet.
4. Create a browser bookmark named **Save to DropKeep** and paste the copied code into its URL field.
5. On a page you want to save, optionally select text and click the bookmark.
6. DropKeep opens with the page title, URL and selected text prefilled. Review the draft before saving.

The bookmarklet opens a new DropKeep tab and passes data through URL query parameters. DropKeep limits field sizes, accepts only HTTP/HTTPS page URLs, and removes capture parameters from its own address bar after loading them.

The bookmarklet does not include an access PIN or API credential. It only transfers the current page title, URL and selected text. The destination app still uses its normal authentication and local storage/sync rules.
