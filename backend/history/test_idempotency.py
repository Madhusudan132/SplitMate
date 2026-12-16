
import copy
import json
import uuid

from django.test import TestCase

from .models import SavedBill


class BillIdempotencyTests(TestCase):

    def setUp(self):
        self.url = "/api/history/bills/"

        self.guest_token = "a" * 64
        self.other_guest_token = "b" * 64

        self.client_id = str(uuid.uuid4())

        self.payload = {
            "clientId": self.client_id,
            "title": "Dinner with Friends",
            "grandTotal": 100000,

            "friends": [
                {
                    "id": "friend_1",
                    "name": "Rahul",
                    "share": 50000,
                },
                {
                    "id": "friend_2",
                    "name": "Amit",
                    "share": 50000,
                },
            ],

            "payments": {
                "friend_1": 100000,
                "friend_2": 0,
            },

            "transfers": [
                {
                    "fromId": "friend_2",
                    "toId": "friend_1",
                    "amount": 50000,
                    "status": "pending",
                    "paid": False,
                }
            ],

            "receiptData": {},
            "upiIds": {},
        }

    def create_bill(self, payload=None, token=None):
        return self.client.post(
            self.url,
            data=json.dumps(
                self.payload if payload is None else payload
            ),
            content_type="application/json",
            HTTP_X_GUEST_TOKEN=token or self.guest_token,
        )

    def test_create_new_bill(self):
        response = self.create_bill()

        self.assertEqual(response.status_code, 201)
        self.assertEqual(SavedBill.objects.count(), 1)

        self.assertEqual(
            response.json()["clientId"],
            self.client_id,
        )

    def test_duplicate_request_returns_existing_bill(self):
        first = self.create_bill()
        second = self.create_bill()

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 200)

        self.assertEqual(
            first.json()["id"],
            second.json()["id"],
        )

        self.assertEqual(SavedBill.objects.count(), 1)

    def test_conflicting_payload_is_rejected(self):
        first = self.create_bill()

        self.assertEqual(first.status_code, 201)

        changed = copy.deepcopy(self.payload)
        changed["title"] = "Different Bill"

        response = self.create_bill(changed)

        self.assertEqual(response.status_code, 409)
        self.assertEqual(SavedBill.objects.count(), 1)

        self.assertEqual(
            SavedBill.objects.get().title,
            "Dinner with Friends",
        )

    def test_same_client_id_for_different_guests(self):
        first = self.create_bill()

        second = self.create_bill(
            token=self.other_guest_token
        )

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)

        self.assertNotEqual(
            first.json()["id"],
            second.json()["id"],
        )

        self.assertEqual(SavedBill.objects.count(), 2)

    def test_invalid_client_id(self):
        payload = copy.deepcopy(self.payload)
        payload["clientId"] = "invalid-uuid"

        response = self.create_bill(payload)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(SavedBill.objects.count(), 0)

    def test_legacy_client_without_client_id(self):
        payload = copy.deepcopy(self.payload)
        payload.pop("clientId")

        response = self.create_bill(payload)

        self.assertEqual(response.status_code, 201)
        self.assertEqual(SavedBill.objects.count(), 1)
        self.assertIsNone(response.json()["clientId"])

    def test_retry_preserves_updated_bill_title(self):
        first = self.create_bill()

        self.assertEqual(first.status_code, 201)

        bill = SavedBill.objects.get()
        bill.title = "Updated Dinner Title"
        bill.save()

        response = self.create_bill()

        self.assertEqual(response.status_code, 200)

        self.assertEqual(
            response.json()["title"],
            "Updated Dinner Title",
        )

        self.assertEqual(SavedBill.objects.count(), 1)

    def test_retry_preserves_confirmed_payment(self):
        first = self.create_bill()

        self.assertEqual(first.status_code, 201)

        bill = SavedBill.objects.get()

        bill.transfers[0]["status"] = "confirmed"
        bill.transfers[0]["paid"] = True

        bill.save()

        response = self.create_bill()

        self.assertEqual(response.status_code, 200)

        transfer = response.json()["transfers"][0]

        self.assertEqual(
            transfer["status"],
            "confirmed",
        )

        self.assertTrue(transfer["paid"])
        self.assertTrue(response.json()["isSettled"])
        self.assertEqual(SavedBill.objects.count(), 1)

    def test_guest_cannot_access_another_guests_bill(self):
        first = self.create_bill()

        self.assertEqual(first.status_code, 201)

        bill_id = first.json()["id"]

        response = self.client.get(
            f"{self.url}{bill_id}/",
            HTTP_X_GUEST_TOKEN=self.other_guest_token,
        )

        self.assertEqual(response.status_code, 404)

    def test_invalid_financial_data_is_rejected(self):
        payload = copy.deepcopy(self.payload)

        payload["grandTotal"] = 99999

        response = self.create_bill(payload)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(SavedBill.objects.count(), 0)
