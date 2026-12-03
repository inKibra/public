@testable import AlarmKitCore
import Foundation
import XCTest

final class AlarmSpecDecodingTests: XCTestCase {
  private let id = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff"

  private func decode(_ json: String) throws -> ScheduleAlarmArgs {
    try JSONDecoder().decode(ScheduleAlarmArgs.self, from: Data(json.utf8))
  }

  func testDecodesFixedAlertWithSnoozeAndTint() throws {
    let args = try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"Wake up","stopLabel":"Stop",
    "snooze":{"label":"Snooze","seconds":540},"tintHex":"#FF8000",
    "schedule":{"type":"fixed","at":"2030-01-02T07:00:00.000Z"}}}
    """)
    XCTAssertEqual(args.fingerprint, "fp")
    XCTAssertEqual(args.spec.id.alarmId, id)
    XCTAssertEqual(args.spec.snooze, AlarmSnoozeSpec(label: "Snooze", seconds: 540))
    XCTAssertEqual(args.spec.tint, AlarmTint(hex: "#FF8000"))
    XCTAssertEqual(args.spec.kind, .alert(schedule: .fixed(Date(timeIntervalSince1970: 1_893_567_600))))
  }

  func testOrdersRelativeWeekdaysAndDecodesCountdown() throws {
    let args = try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"countdown","title":"Rest over","stopLabel":"Done",
    "durationSeconds":90,"countdown":{"title":"Resting","pauseLabel":"Pause","pausedTitle":"Paused","resumeLabel":"Resume"},
    "schedule":{"type":"relative","hour":6,"minute":30,"weekdays":["friday","monday"]}}}
    """)
    guard case .countdown(let duration, let presentation, let schedule) = args.spec.kind else {
      return XCTFail("expected countdown")
    }
    XCTAssertEqual(duration, 90)
    XCTAssertEqual(presentation.pausedTitle, "Paused")
    XCTAssertEqual(schedule, .relative(hour: 6, minute: 30, weekdays: [.monday, .friday]))
  }

  func testRejectsUppercaseIdsOutOfRangeTimesAndBadTint() {
    let upper = id.uppercased()
    XCTAssertThrowsError(try decode("""
    {"fingerprint":"fp","spec":{"id":"\(upper)","kind":"alert","title":"t","stopLabel":"s","schedule":{"type":"fixed","at":"2030-01-02T07:00:00Z"}}}
    """))
    XCTAssertThrowsError(try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"t","stopLabel":"s","schedule":{"type":"relative","hour":24,"minute":0,"weekdays":[]}}}
    """))
    XCTAssertThrowsError(try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"t","stopLabel":"s","tintHex":"red","schedule":{"type":"fixed","at":"2030-01-02T07:00:00Z"}}}
    """))
    XCTAssertThrowsError(try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"","stopLabel":"s","schedule":{"type":"fixed","at":"2030-01-02T07:00:00Z"}}}
    """))
  }

  func testCarriesAnOpaquePresentationAndRejectsAnEmptyOne() throws {
    let args = try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"t","stopLabel":"s",
    "presentation":"{\\"countdown\\":\\"abc\\"}","schedule":{"type":"fixed","at":"2030-01-02T07:00:00Z"}}}
    """)
    XCTAssertEqual(args.spec.presentation, #"{"countdown":"abc"}"#)
    XCTAssertNil(try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"t","stopLabel":"s","schedule":{"type":"fixed","at":"2030-01-02T07:00:00Z"}}}
    """).spec.presentation)
    XCTAssertThrowsError(try decode("""
    {"fingerprint":"fp","spec":{"id":"\(id)","kind":"alert","title":"t","stopLabel":"s","presentation":"","schedule":{"type":"fixed","at":"2030-01-02T07:00:00Z"}}}
    """))
  }

  func testFingerprintStorePrunesAlarmsAlarmKitNoLongerHolds() throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "AlarmKitCoreTests.\(UUID().uuidString)"))
    let store = AlarmFingerprintStore(defaults: defaults)
    let kept = UUID()
    let fired = UUID()
    store.set("a", for: kept)
    store.set("b", for: fired)
    store.prune(keeping: [kept])
    XCTAssertEqual(store.fingerprint(for: kept), "a")
    XCTAssertNil(store.fingerprint(for: fired))
  }

  func testFailureResponseMatchesGuestWireContract() throws {
    let data = try JSONEncoder().encode(NativeFailureResponse(error: .unsupportedOs))
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(object["status"] as? String, "error")
    let error = try XCTUnwrap(object["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "unsupportedOs")
    XCTAssertEqual(error["minimumIosVersion"] as? String, "26.0")
    XCTAssertNil(error["id"])
  }
}
