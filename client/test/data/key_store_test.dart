import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zalos/src/data/key_store.dart';

/// Two macOS keychains: calls without `mOptions` use the store's primary
/// (data protection) keychain, calls with `mOptions` use the login keychain.
class _TwoKeychains extends FlutterSecureStorage {
  _TwoKeychains();

  final Map<String, String> primary = {};
  final Map<String, String> login = {};

  Map<String, String> _pick(AppleOptions? m) => m == null ? primary : login;

  @override
  Future<String?> read({
    required String key,
    AppleOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    AppleOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => _pick(mOptions)[key];

  @override
  Future<void> write({
    required String key,
    required String? value,
    AppleOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    AppleOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => _pick(mOptions)[key] = value!;

  @override
  Future<void> delete({
    required String key,
    AppleOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    AppleOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => _pick(mOptions).remove(key);
}

void main() {
  setUp(() => debugDefaultTargetPlatformOverride = TargetPlatform.macOS);
  tearDown(() => debugDefaultTargetPlatformOverride = null);

  test('macOS reads the login keychain when the primary keychain has no item', () async {
    // An ad-hoc signed build saved the pairing in the login keychain; the data
    // protection keychain answers "not found" on the next launch.
    final storage = _TwoKeychains()..login['k'] = 'paired';
    expect(await SecureKeyStore(storage).read('k'), 'paired');
  });

  test('macOS prefers the primary keychain', () async {
    final storage = _TwoKeychains()
      ..primary['k'] = 'new'
      ..login['k'] = 'old';
    expect(await SecureKeyStore(storage).read('k'), 'new');
  });

  test('macOS delete clears both keychains', () async {
    final storage = _TwoKeychains()
      ..primary['k'] = 'a'
      ..login['k'] = 'b';
    await SecureKeyStore(storage).delete('k');
    expect(storage.primary, isEmpty);
    expect(storage.login, isEmpty);
    expect(await SecureKeyStore(storage).read('k'), isNull);
  });
}
