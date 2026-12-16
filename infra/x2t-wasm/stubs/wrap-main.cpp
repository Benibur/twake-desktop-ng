
// x2t-wasm (appended to X2tConverter/src/main.cpp by build.sh, from CryptPad's onlyoffice-x2t-wasm):
// exported entry point, `x2t <params.xml>` without process arguments.
extern "C" {
	int main1(char* xmlPath)
	{
		char empty[] = "";
		char* argv[2] = { empty, xmlPath };
		return main(2, argv);
	}
}
