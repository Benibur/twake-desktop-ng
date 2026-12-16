// x2t-wasm: doctrenderer without a JavaScript engine.
// In ONLYOFFICE/core, doctrenderer runs sdkjs in V8 to render the internal format to PDF/images, apply
// collaboration changes or run docbuilder scripts. There is no V8 in WebAssembly: these entry points exist so
// that x2t links, and fail cleanly (x2t then returns a conversion error). OOXML <-> internal format (DOCY/XLSY/
// PPTY) conversions, the ones used by Twake Desktop NG, do not go through doctrenderer.
// Same idea as CryptPad's doctrenderer_empty.cpp / docbuilder_empty.cpp (onlyoffice-x2t-wasm), rewritten for
// the 10.0 headers. AGPL-3.0-only, like ONLYOFFICE/core.
#include <iostream>
#include "../doctrenderer.h"
#include "../docbuilder.h"

namespace NSDoctRenderer
{
	void CDocBuilder::Initialize(const wchar_t* directory) { (void)directory; }
	void CDocBuilder::Dispose() {}

	CDoctrenderer::CDoctrenderer(const std::wstring& sAllFontsPath) : m_pInternal(nullptr) { (void)sAllFontsPath; }
	CDoctrenderer::~CDoctrenderer() {}
	void CDoctrenderer::LoadConfig(const std::wstring& sConfigDir, const std::wstring& sAllFontsPath)
	{
		(void)sConfigDir; (void)sAllFontsPath;
	}
	bool CDoctrenderer::Execute(const std::wstring& strXml, std::wstring& strError)
	{
		(void)strXml;
		std::cerr << "x2t-wasm: doctrenderer (JS engine) is not available in this build" << std::endl;
		strError = L"<result><error code=\"x2t-wasm: no doctrenderer\" /></result>";
		return false;
	}
	std::vector<std::wstring> CDoctrenderer::GetImagesInChanges() { return {}; }
	void CDoctrenderer::CreateCache(const std::wstring& sAllFontsPath, const std::wstring& sCacheDir)
	{
		(void)sAllFontsPath; (void)sCacheDir;
	}
	void CDoctrenderer::CreateSnapshots() {}
	void CDoctrenderer::SetAdditionalParam(const AdditionalParamType& type, void* data) { (void)type; (void)data; }
}
