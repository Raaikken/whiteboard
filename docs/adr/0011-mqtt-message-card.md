# 0011: MQTT messages as self-contained cards

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Designing MQTT messages is one of the main uses of the board. A message needs:
- the publishing device and the receiving device
- topic, QoS and retain
- payload, rate and notes.

There were three ways to put this on the board:
- device objects joined by a connector, where the message is the arrow between them
- a self-contained card
- both.

## Decision
A message is a single `mqtt` card object. Sender and receiver are device **names**, typed on the card, not links to
other objects. Each field is edited separately. See [design/14](../design/14-mqtt-message-card.md).

## Consequences
- **No new relationships:** the server keeps no links between objects. Erasing, moving, compacting and
  exporting each card on its own works like any other object, and there's nothing to keep consistent when a
  device is erased.
- **Readable and exportable:** a card shows the whole message, and exporting every card as a spec table is
  straightforward.
- **Device names can drift:** names are strings, so the same device can end up spelled two ways. The editor
  suggests the names already used on the board to limit this.
- **No visual topology:** the board doesn't draw devices with messages flowing between them. Users who want a
  topology picture can draw labeled shapes and arrows next to the cards ([design/13](../design/13-shapes-and-labels.md)),
  but these aren't linked to the cards.

## Alternatives considered
- **Device objects plus bound connectors:** this gives a real topology diagram and a single place to rename a
  device. It was rejected for now because it needs object bindings (connectors following moving objects, and
  what happens when an endpoint is erased), routing, and a payload display along an arrow. All of that is much
  more work in both the protocol and the client.
- **Both cards and connectors:** has the cost of both. If topology views are wanted later, connectors that
  reference cards can be added without changing the card object.
