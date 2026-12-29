import SwiftUI

struct SignIn: View {
    let host: String
    let pairing: Bool
    let busy: Bool
    let message: String?
    let submit: (String) -> Void
    @State private var code = ""
    @FocusState private var editing: Bool

    var body: some View {
        ScrollView {
            VStack(spacing: editing ? 12 : 22) {
                VStack(spacing: 12) {
                    if !editing {
                        Image("ForgeNow").interpolation(.none).resizable().scaledToFit()
                            .frame(maxWidth: 340)
                            .accessibilityHidden(true)
                    }
                    Text(pairing ? "Pair with Forge" : "Sign in to Forge")
                        .font(editing ? .title2.bold() : .largeTitle.bold())
                    HStack(spacing: 6) {
                        Image(systemName: "server.rack").accessibilityHidden(true)
                        Text(verbatim: host)
                    }.font(.subheadline).foregroundStyle(Color.primary.opacity(0.8))
                }
                if pairing {
                    VStack(alignment: .leading, spacing: 12) {
                        let field = "Pairing code or link"
                        SecureField(field, text: $code, prompt: Text(field).foregroundStyle(Color.primary.opacity(0.75)))
                            .focused($editing)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .multilineTextAlignment(.leading)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 50)
                            .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                            .overlay {
                                RoundedRectangle(cornerRadius: 12)
                                    .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                            }
                            .submitLabel(.go)
                            .onSubmit { if !code.isEmpty && !busy { connect() } }
                        if !editing {
                            Text("Run `forge web-pair` on your Mac. Links expire after 10 minutes.")
                                .font(.subheadline)
                                .foregroundStyle(Color.primary.opacity(0.78))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if let message {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                            .accessibilityHidden(true)
                        Text(message)
                            .foregroundStyle(.primary)
                            .font(.callout)
                            .multilineTextAlignment(.leading)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityElement(children: .combine)
                }
                let title = pairing ? "Connect" : "Sign in with SSO"
                Button(title, systemImage: pairing ? "arrow.right" : "person.badge.key.fill", action: connect)
                    .labelStyle(.iconOnly)
                    .controlSize(.extraLarge)
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.circle)
                    .help(title)
                    .disabled(busy || (pairing && code.isEmpty))
            }
            .opacity(busy ? 0 : 1)
            .accessibilityHidden(busy)
            .overlay { if busy { ProgressView("Signing in").labelsHidden() } }
            .multilineTextAlignment(.center)
            .frame(maxWidth: 380)
            .padding(.horizontal, 24).padding(.vertical, editing ? 12 : 24)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .scrollBounceBehavior(.basedOnSize)
        .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
    }

    private func connect() {
        editing = false
        let input = code
        code = ""
        submit(input)
    }
}
