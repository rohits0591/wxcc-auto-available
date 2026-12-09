// Dev/test host only. In production host dist/auto-available-widget.js on HTTPS
// (S3/CloudFront, Azure Blob, IIS, nginx...). Desktop will block http:// scripts.
const express = require("express");
const app = express();
const port = process.env.PORT || 5001;
app.use((req, res, next) => { res.set("Access-Control-Allow-Origin", "*"); next(); });
app.use(express.static(__dirname + "/dist"));
app.listen(port, () => console.log(`Serving dist/ on http://localhost:${port}`));
