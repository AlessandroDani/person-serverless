import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, DeleteCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";

process.env.AWS_REGION = "us-east-2";
process.env.TABLE_NAME = "UsersTable-test";
process.env.SQS_URL = "https://sqs.us-east-2.amazonaws.com/000000000000/cola-test";
process.env.SNS_TOPIC_ARN = "arn:aws:sns:us-east-2:000000000000:tema-test";

const { getUsers, postUsers, sendEmailWorker } = await import("./handler.js");

const dynamo = mockClient(DynamoDBDocumentClient);
const sqs = mockClient(SQSClient);
const sns = mockClient(SNSClient);

beforeEach(() => {
    dynamo.reset();
    sqs.reset();
    sns.reset();
});

const post = (body) => postUsers({ body: JSON.stringify(body) });

test("getUsers recorre todas las páginas del Scan", async () => {
    dynamo.on(ScanCommand)
        .resolvesOnce({ Items: [{ id: "1" }], LastEvaluatedKey: { id: "1" } })
        .resolvesOnce({ Items: [{ id: "2" }] });

    const response = await getUsers();

    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body).data, [{ id: "1" }, { id: "2" }]);
    const calls = dynamo.commandCalls(ScanCommand);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args[0].input.TableName, "UsersTable-test");
    assert.deepEqual(calls[1].args[0].input.ExclusiveStartKey, { id: "1" });
});

test("getUsers no expone el error interno", async () => {
    dynamo.on(ScanCommand).rejects(new Error("arn:aws:dynamodb:... no autorizado"));

    const response = await getUsers();

    assert.equal(response.statusCode, 500);
    assert.doesNotMatch(response.body, /arn:aws/);
});

test("postUsers guarda con condición, encola y responde 201", async () => {
    dynamo.on(PutCommand).resolves({});
    sqs.on(SendMessageCommand).resolves({ MessageId: "m-1" });

    const response = await post({ name: " Ana ", email: "ana@x.com" });

    assert.equal(response.statusCode, 201);
    const put = dynamo.commandCalls(PutCommand)[0].args[0].input;
    assert.equal(put.TableName, "UsersTable-test");
    assert.equal(put.ConditionExpression, "attribute_not_exists(id)");
    assert.equal(put.Item.name, "Ana");
    assert.ok(put.Item.createdAt);
    const message = sqs.commandCalls(SendMessageCommand)[0].args[0].input;
    assert.equal(message.QueueUrl, process.env.SQS_URL);
    assert.equal(JSON.parse(message.MessageBody).id, put.Item.id);
});

test("postUsers responde 400 con JSON inválido o datos incompletos, sin tocar AWS", async () => {
    assert.equal((await postUsers({ body: "{no es json" })).statusCode, 400);
    assert.equal((await post({ name: "Ana" })).statusCode, 400);
    assert.equal((await post({ name: "Ana", email: "no-es-correo" })).statusCode, 400);
    assert.equal(dynamo.calls().length, 0);
    assert.equal(sqs.calls().length, 0);
});

test("postUsers revierte el registro si no se pudo encolar el correo", async () => {
    dynamo.on(PutCommand).resolves({});
    dynamo.on(DeleteCommand).resolves({});
    sqs.on(SendMessageCommand).rejects(new Error("SQS caído"));

    const response = await post({ name: "Ana", email: "ana@x.com" });

    assert.equal(response.statusCode, 500);
    const savedId = dynamo.commandCalls(PutCommand)[0].args[0].input.Item.id;
    const deleted = dynamo.commandCalls(DeleteCommand)[0].args[0].input;
    assert.deepEqual(deleted.Key, { id: savedId });
});

test("sendEmailWorker reporta solo los mensajes que fallaron", async () => {
    sns.on(PublishCommand).resolvesOnce({ MessageId: "ok" }).rejectsOnce(new Error("SNS caído"));

    const result = await sendEmailWorker({
        Records: [
            { messageId: "m-1", body: JSON.stringify({ id: "1", name: "Ana" }) },
            { messageId: "m-2", body: JSON.stringify({ id: "2", name: "Luis" }) },
            { messageId: "m-3", body: "{roto" },
        ],
    });

    assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: "m-2" }, { itemIdentifier: "m-3" }] });
    const publish = sns.commandCalls(PublishCommand)[0].args[0].input;
    assert.equal(publish.TopicArn, process.env.SNS_TOPIC_ARN);
    assert.match(publish.Message, /Ana/);
});
