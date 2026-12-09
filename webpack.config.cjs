const path = require("path");
module.exports = {
  mode: "production",
  entry: "./src/auto-available-widget.js",
  output: { path: path.resolve(__dirname, "dist"), filename: "auto-available-widget.js" },
  module: {
    rules: [{
      test: /\.js$/, exclude: /node_modules/,
      use: { loader: "babel-loader", options: { presets: [["@babel/preset-env", { targets: "last 2 Chrome versions, last 2 Edge versions, last 2 Firefox versions" }]] } }
    }]
  }
};
