// x2t-wasm: Emscripten --pre-js (from CryptPad's onlyoffice-x2t-wasm, same interface as their x2t.js).
// The module is initialised without running main(): conversions are started with
// Module.ccall('main1', 'number', ['string'], ['/path/params.xml']). In a browser, x2t.wasm is loaded with the
// same query string as x2t.js (cache busting); in Node (Electron utilityProcess), next to x2t.js.
Module.noInitialRun = true;
Module.noExitRuntime = true;
(function() {
	let suffix;
	if (typeof document != 'undefined' && document.currentScript) {
		const mySrc = document.currentScript.getAttribute('src');
		suffix = new URL(mySrc, document.baseURI).search;
	} else {
		suffix = '';
	}

	Module.locateFile = function(path, prefix) {
		return prefix + path + suffix;
	};
})();
